//! What every command needs: the API URL, the sign-in, the organization, output.

use anyhow::{anyhow, Result};
use serde_json::Value;

use crate::api::{seg, ApiError, Client};
use crate::config::{normalize_url, Config, OrgRef, Store, DEFAULT_API_URL, DEFAULT_CONSOLE_URL};
use crate::output::Out;

/// A failure with its own exit code (see `desky --help`).
#[derive(Debug)]
pub struct Exit {
    pub code: i32,
    pub message: String,
}

impl std::fmt::Display for Exit {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for Exit {}

pub const EXIT_ERROR: i32 = 1;
pub const EXIT_USAGE: i32 = 2;
pub const EXIT_NOT_SIGNED_IN: i32 = 3;
pub const EXIT_API: i32 = 4;
pub const EXIT_NO_ORG: i32 = 5;

pub fn usage(message: impl Into<String>) -> anyhow::Error {
    anyhow!(Exit {
        code: EXIT_USAGE,
        message: message.into()
    })
}

pub fn not_signed_in() -> anyhow::Error {
    anyhow!(Exit {
        code: EXIT_NOT_SIGNED_IN,
        message: "You are not signed in. Run `desky login` (or set DESKY_TOKEN).".into(),
    })
}

/// Turn an API error into an exit; a rejected token reads as "sign in again".
pub fn api(e: ApiError) -> anyhow::Error {
    if e.status == 401 {
        return anyhow!(Exit {
            code: EXIT_NOT_SIGNED_IN,
            message: format!("{e}\nYour sign-in was rejected. Run `desky login` again."),
        });
    }
    anyhow!(Exit {
        code: EXIT_API,
        message: e.to_string()
    })
}

pub struct Ctx {
    pub store: Store,
    pub cfg: Config,
    pub out: Out,
    api_url_flag: Option<String>,
    org_flag: Option<String>,
}

impl Ctx {
    pub fn new(
        store: Store,
        out: Out,
        api_url_flag: Option<String>,
        org_flag: Option<String>,
    ) -> Result<Self> {
        let cfg = store.config()?;
        Ok(Self {
            store,
            cfg,
            out,
            api_url_flag,
            org_flag,
        })
    }

    pub fn api_url(&self) -> String {
        normalize_url(
            self.api_url_flag
                .as_deref()
                .or(self.cfg.api_url.as_deref())
                .unwrap_or(DEFAULT_API_URL),
        )
    }

    /// The console the person approves a sign-in on. The default follows the
    /// API: api.desky.work → app.desky.work, api-stage.desky.work → stage.desky.work.
    pub fn console_url(&self) -> String {
        if let Some(c) = &self.cfg.console_url {
            return normalize_url(c);
        }
        console_for(&self.api_url())
    }

    /// `DESKY_TOKEN` wins; otherwise the stored sign-in for this API URL.
    pub fn token(&self) -> Result<Option<String>> {
        if let Some(t) = std::env::var("DESKY_TOKEN")
            .ok()
            .filter(|t| !t.trim().is_empty())
        {
            return Ok(Some(t.trim().to_string()));
        }
        Ok(self
            .store
            .credentials()?
            .filter(|c| normalize_url(&c.api_url) == self.api_url())
            .map(|c| c.token))
    }

    pub fn anon(&self) -> Result<Client> {
        Client::new(&self.api_url(), None)
    }

    pub fn client(&self) -> Result<Client> {
        match self.token()? {
            Some(t) => Client::new(&self.api_url(), Some(t)),
            None => Err(not_signed_in()),
        }
    }

    /// The organization: `--org` / `DESKY_ORG`, else the one `desky org use` saved.
    /// Accepts an id (`org_…`), a slug or a name.
    pub fn org_id(&self, client: &Client) -> Result<String> {
        let wanted = self.org_flag.clone().filter(|s| !s.trim().is_empty());
        match wanted {
            Some(w) => Ok(resolve_org(client, &w)?.id),
            None => match &self.cfg.org {
                Some(o) => Ok(o.id.clone()),
                None => Err(anyhow!(Exit {
                    code: EXIT_NO_ORG,
                    message: "No organization chosen. Run `desky org use <org>` or pass --org."
                        .into(),
                })),
            },
        }
    }

    pub fn save_config(&mut self) -> Result<()> {
        self.store.save_config(&self.cfg)
    }
}

pub fn console_for(api_url: &str) -> String {
    let url = normalize_url(api_url);
    if let Some(rest) = url.strip_prefix("https://api-") {
        return format!("https://{rest}");
    }
    if let Some(rest) = url.strip_prefix("https://api.") {
        return format!("https://app.{rest}");
    }
    if url == DEFAULT_API_URL {
        return DEFAULT_CONSOLE_URL.into();
    }
    DEFAULT_CONSOLE_URL.into()
}

pub fn list_orgs(client: &Client) -> Result<Vec<Value>> {
    let data = client.get("/v1/organizations").map_err(api)?;
    let arr = data
        .get("organizations")
        .cloned()
        .or_else(|| {
            if data.is_array() {
                Some(data.clone())
            } else {
                None
            }
        })
        .unwrap_or(Value::Array(vec![]));
    Ok(arr.as_array().cloned().unwrap_or_default())
}

pub fn org_ref(o: &Value) -> OrgRef {
    OrgRef {
        id: o
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string(),
        slug: o.get("slug").and_then(|v| v.as_str()).map(String::from),
        name: o.get("name").and_then(|v| v.as_str()).map(String::from),
    }
}

pub fn resolve_org(client: &Client, wanted: &str) -> Result<OrgRef> {
    let w = wanted.trim();
    let orgs = list_orgs(client)?;
    let hit = orgs.iter().find(|o| {
        let s = |k: &str| o.get(k).and_then(|v| v.as_str()).unwrap_or_default();
        s("id") == w || s("slug").eq_ignore_ascii_case(w) || s("name").eq_ignore_ascii_case(w)
    });
    match hit {
        Some(o) => Ok(org_ref(o)),
        None if w.starts_with("org_") => Ok(OrgRef {
            id: w.to_string(),
            slug: None,
            name: None,
        }),
        None => Err(anyhow!(Exit {
            code: EXIT_NO_ORG,
            message: format!(
                "No organization you belong to is called \"{w}\". See `desky org list`."
            ),
        })),
    }
}

/// An agent by id (`prj_…`) or by name.
pub fn resolve_agent(client: &Client, org: &str, wanted: &str) -> Result<String> {
    let w = wanted.trim();
    if w.starts_with("prj_") {
        return Ok(w.to_string());
    }
    let data = client
        .get(&format!("/v1/organizations/{}/agents", seg(org)))
        .map_err(api)?;
    let agents = data.as_array().cloned().unwrap_or_default();
    let matches: Vec<&Value> = agents
        .iter()
        .filter(|a| {
            a.get("name")
                .and_then(|v| v.as_str())
                .is_some_and(|n| n.eq_ignore_ascii_case(w))
        })
        .collect();
    match matches.as_slice() {
        [one] => Ok(one
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string()),
        [] => Err(usage(format!(
            "No agent called \"{w}\" in this organization. See `desky agent list`."
        ))),
        _ => Err(usage(format!(
            "More than one agent is called \"{w}\"; use its id (prj_…)."
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn console_follows_the_api() {
        assert_eq!(
            console_for("https://api.desky.work"),
            "https://app.desky.work"
        );
        assert_eq!(
            console_for("https://api-stage.desky.work/"),
            "https://stage.desky.work"
        );
        assert_eq!(console_for("http://localhost:8787"), DEFAULT_CONSOLE_URL);
    }
}
