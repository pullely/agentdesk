//! `desky api <METHOD> <PATH>`: any Desky API call, signed in, like `gh api`.

use anyhow::Result;
use clap::Args;
use reqwest::Method;
use serde_json::{Map, Value};

use crate::api::seg;
use crate::commands::data::read_value;
use crate::ctx::{api, usage, Ctx};

#[derive(Debug, Args)]
pub struct ApiArgs {
    /// GET, POST, PUT, PATCH or DELETE
    pub method: String,
    /// The path, for example /v1/organizations/{org}/agents. {org} is the organization in use.
    pub path: String,
    /// The JSON body: inline, `@file`, or `-` for stdin
    #[arg(long, short = 'd')]
    pub data: Option<String>,
    /// A body field, `key=value` (a JSON value when it parses as one, else a string). Repeatable.
    #[arg(long = "field", short = 'f', value_name = "KEY=VALUE")]
    pub fields: Vec<String>,
    /// A query parameter, `key=value`. Repeatable.
    #[arg(long = "query", short = 'q', value_name = "KEY=VALUE")]
    pub query: Vec<String>,
    /// Send this Idempotency-Key header (writes are then safe to retry)
    #[arg(long)]
    pub idempotency_key: Option<String>,
}

fn split_kv(s: &str) -> Result<(String, String)> {
    match s.split_once('=') {
        Some((k, v)) if !k.is_empty() => Ok((k.to_string(), v.to_string())),
        _ => Err(usage(format!("Expected key=value, got \"{s}\""))),
    }
}

pub fn run(ctx: &mut Ctx, a: ApiArgs) -> Result<()> {
    let method = Method::from_bytes(a.method.to_ascii_uppercase().as_bytes())
        .map_err(|_| usage("Unknown HTTP method"))?;
    let client = ctx.client()?;
    let mut path = a.path.clone();
    if !path.starts_with('/') {
        path.insert(0, '/');
    }
    if path.contains("{org}") {
        path = path.replace("{org}", &seg(&ctx.org_id(&client)?));
    }
    let mut body = match &a.data {
        Some(d) => Some(read_value(d)?),
        None => None,
    };
    if !a.fields.is_empty() {
        let mut map = match body.take() {
            Some(Value::Object(m)) => m,
            None => Map::new(),
            Some(_) => return Err(usage("--field needs the body to be a JSON object")),
        };
        for f in &a.fields {
            let (k, v) = split_kv(f)?;
            map.insert(k, serde_json::from_str(&v).unwrap_or(Value::String(v)));
        }
        body = Some(Value::Object(map));
    }
    let query = a
        .query
        .iter()
        .map(|q| split_kv(q))
        .collect::<Result<Vec<_>>>()?;
    let mut req = client.request(method, &path);
    if !query.is_empty() {
        req = req.query(&query);
    }
    if let Some(b) = &body {
        req = req.json(b);
    }
    if let Some(k) = &a.idempotency_key {
        req = req.header("idempotency-key", k);
    }
    let page = client.send(req).map_err(api)?;
    // Always JSON: this is the scripting door.
    let out = if page.cursor.is_some() {
        serde_json::json!({ "data": page.data, "cursor": page.cursor })
    } else {
        page.data
    };
    println!("{}", serde_json::to_string_pretty(&out)?);
    Ok(())
}
