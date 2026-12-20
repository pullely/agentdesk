//! The HTTP client for the Desky API (api-edge).
//!
//! Every success is `{ "data": …, "meta": { "requestId", "cursor" } }` and every
//! failure `{ "error": { "code", "message", "details", "requestId" } }`.

use std::fmt;
use std::time::Duration;

use reqwest::blocking::{Client as Http, RequestBuilder};
use reqwest::{Method, StatusCode};
use serde_json::Value;

pub const USER_AGENT: &str = concat!("desky-cli/", env!("CARGO_PKG_VERSION"));

#[derive(Debug, Clone)]
pub struct ApiError {
    pub status: u16,
    pub code: String,
    pub message: String,
    pub request_id: Option<String>,
}

impl fmt::Display for ApiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} ({})", self.message, self.code)?;
        if let Some(id) = &self.request_id {
            write!(f, " [request {id}]")?;
        }
        Ok(())
    }
}

impl std::error::Error for ApiError {}

/// A successful response: the unwrapped `data` and the page cursor, if any.
#[derive(Debug, Clone)]
pub struct Page {
    pub data: Value,
    pub cursor: Option<String>,
}

pub struct Client {
    http: Http,
    base: String,
    token: Option<String>,
}

impl Client {
    pub fn new(base: &str, token: Option<String>) -> anyhow::Result<Self> {
        let http = Http::builder()
            .user_agent(USER_AGENT)
            .connect_timeout(Duration::from_secs(15))
            // Long enough for a held relay wait (25 s) and a slow playground turn.
            .timeout(Duration::from_secs(120))
            .build()?;
        Ok(Self {
            http,
            base: crate::config::normalize_url(base),
            token,
        })
    }

    pub fn base(&self) -> &str {
        &self.base
    }

    fn url(&self, path: &str) -> String {
        if path.starts_with("http://") || path.starts_with("https://") {
            path.to_string()
        } else if path.starts_with('/') {
            format!("{}{}", self.base, path)
        } else {
            format!("{}/{}", self.base, path)
        }
    }

    pub fn request(&self, method: Method, path: &str) -> RequestBuilder {
        let mut req = self
            .http
            .request(method, self.url(path))
            .header("accept", "application/json");
        if let Some(token) = &self.token {
            req = req.bearer_auth(token);
        }
        req
    }

    /// Send and unwrap the envelope.
    pub fn send(&self, req: RequestBuilder) -> Result<Page, ApiError> {
        let resp = req.send().map_err(|e| ApiError {
            status: 0,
            code: "network_error".into(),
            message: format!("could not reach {}: {}", self.base, root_cause(&e)),
            request_id: None,
        })?;
        let status = resp.status();
        let request_id = resp
            .headers()
            .get("x-request-id")
            .and_then(|v| v.to_str().ok())
            .map(String::from);
        let text = resp.text().unwrap_or_default();
        parse_response(status, &text, request_id)
    }

    pub fn call(
        &self,
        method: Method,
        path: &str,
        query: &[(String, String)],
        body: Option<&Value>,
    ) -> Result<Page, ApiError> {
        let mut req = self.request(method, path);
        if !query.is_empty() {
            req = req.query(query);
        }
        if let Some(body) = body {
            req = req.json(body);
        }
        self.send(req)
    }

    pub fn get(&self, path: &str) -> Result<Value, ApiError> {
        self.call(Method::GET, path, &[], None).map(|p| p.data)
    }

    pub fn get_q(&self, path: &str, query: &[(String, String)]) -> Result<Page, ApiError> {
        self.call(Method::GET, path, query, None)
    }

    pub fn post(&self, path: &str, body: Option<&Value>) -> Result<Value, ApiError> {
        self.call(Method::POST, path, &[], body).map(|p| p.data)
    }

    pub fn delete(&self, path: &str) -> Result<Value, ApiError> {
        self.call(Method::DELETE, path, &[], None).map(|p| p.data)
    }
}

fn root_cause(e: &dyn std::error::Error) -> String {
    let mut cur: &dyn std::error::Error = e;
    while let Some(next) = cur.source() {
        cur = next;
    }
    cur.to_string()
}

pub fn parse_response(
    status: StatusCode,
    text: &str,
    request_id: Option<String>,
) -> Result<Page, ApiError> {
    let body: Option<Value> = serde_json::from_str(text).ok();
    if status.is_success() {
        return Ok(match body {
            Some(Value::Object(mut map)) if map.contains_key("data") => {
                let cursor = map
                    .get("meta")
                    .and_then(|m| m.get("cursor"))
                    .and_then(|c| c.as_str())
                    .map(String::from);
                Page {
                    data: map.remove("data").unwrap_or(Value::Null),
                    cursor,
                }
            }
            Some(other) => Page {
                data: other,
                cursor: None,
            },
            None if text.is_empty() => Page {
                data: Value::Null,
                cursor: None,
            },
            None => Page {
                data: Value::String(text.to_string()),
                cursor: None,
            },
        });
    }
    let err = body.as_ref().and_then(|b| b.get("error"));
    let field = |k: &str| {
        err.and_then(|e| e.get(k))
            .and_then(|v| v.as_str())
            .map(String::from)
    };
    Err(ApiError {
        status: status.as_u16(),
        code: field("code").unwrap_or_else(|| format!("http_{}", status.as_u16())),
        message: field("message").unwrap_or_else(|| {
            if text.trim().is_empty() {
                status
                    .canonical_reason()
                    .unwrap_or("request failed")
                    .to_string()
            } else {
                text.chars().take(200).collect()
            }
        }),
        request_id: field("requestId").or(request_id),
    })
}

/// Percent-encode one path segment (ids, store names, item keys).
pub fn seg(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unwraps_the_envelope() {
        let p = parse_response(
            StatusCode::OK,
            r#"{"data":{"a":1},"meta":{"requestId":"r","cursor":"c2"}}"#,
            None,
        )
        .unwrap();
        assert_eq!(p.data["a"], 1);
        assert_eq!(p.cursor.as_deref(), Some("c2"));
    }

    #[test]
    fn reads_the_error_envelope() {
        let e = parse_response(
            StatusCode::UNAUTHORIZED,
            r#"{"error":{"code":"unauthenticated","message":"Session expired","requestId":"req_1"}}"#,
            None,
        )
        .unwrap_err();
        assert_eq!(e.status, 401);
        assert_eq!(e.code, "unauthenticated");
        assert_eq!(
            e.to_string(),
            "Session expired (unauthenticated) [request req_1]"
        );
    }

    #[test]
    fn copes_with_a_non_json_error() {
        let e = parse_response(StatusCode::BAD_GATEWAY, "", Some("req_9".into())).unwrap_err();
        assert_eq!(e.code, "http_502");
        assert_eq!(e.request_id.as_deref(), Some("req_9"));
    }

    #[test]
    fn encodes_segments() {
        assert_eq!(seg("drafts/2026 a"), "drafts%2F2026%20a");
        assert_eq!(seg("prj_abc-1.x"), "prj_abc-1.x");
    }
}
