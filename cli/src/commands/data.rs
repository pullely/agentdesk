//! `desky job …` and `desky store …`: an agent's jobs and its datastore.

use std::io::Read;

use anyhow::{Context, Result};
use clap::Subcommand;
use serde_json::{json, Value};

use crate::api::seg;
use crate::commands::agent::confirm;
use crate::ctx::{api, resolve_agent, usage, Ctx};

#[derive(Debug, Subcommand)]
pub enum JobCmd {
    /// List an agent's jobs
    #[command(alias = "ls")]
    List { agent: String },
    /// Show one job
    Get { agent: String, job: String },
    /// Run a job now
    Run { agent: String, job: String },
    /// Pause a job
    Pause { agent: String, job: String },
    /// Resume a paused job
    Resume { agent: String, job: String },
    /// List a job's recent fires
    Fires {
        agent: String,
        job: String,
        #[arg(long, default_value_t = 20)]
        limit: u32,
    },
    /// Delete a job
    Delete {
        agent: String,
        job: String,
        #[arg(long, short = 'y')]
        yes: bool,
    },
}

#[derive(Debug, Subcommand)]
pub enum StoreCmd {
    /// List an agent's stores (its own and those shared with it)
    #[command(alias = "ls")]
    List { agent: String },
    /// List the items in a store
    Items {
        agent: String,
        store: String,
        /// Only keys with this prefix
        #[arg(long)]
        prefix: Option<String>,
        #[arg(long, default_value_t = 50)]
        limit: u32,
        /// Continue from an earlier page
        #[arg(long)]
        cursor: Option<String>,
    },
    /// Read one item
    Get {
        agent: String,
        store: String,
        key: String,
    },
    /// Write one item: VALUE is JSON, `@file` to read a file, or `-` for stdin
    Put {
        agent: String,
        store: String,
        key: String,
        value: String,
        /// Only write if the item is still at this version (0: only if it does not exist yet)
        #[arg(long)]
        if_version: Option<u64>,
    },
    /// Delete one item
    Delete {
        agent: String,
        store: String,
        key: String,
        #[arg(long)]
        if_version: Option<u64>,
    },
    /// Export a whole store as JSON lines
    Export { agent: String, store: String },
}

fn agent_base(ctx: &Ctx, client: &crate::api::Client, agent: &str) -> Result<String> {
    let org = ctx.org_id(client)?;
    let id = resolve_agent(client, &org, agent)?;
    Ok(format!(
        "/v1/organizations/{}/projects/{}",
        seg(&org),
        seg(&id)
    ))
}

pub fn run_jobs(ctx: &mut Ctx, cmd: JobCmd) -> Result<()> {
    let client = ctx.client()?;
    let job_path = |agent: &str, job: &str| -> Result<String> {
        Ok(format!(
            "{}/jobs/{}",
            agent_base(ctx, &client, agent)?,
            seg(job)
        ))
    };
    match cmd {
        JobCmd::List { agent } => {
            let rows = client
                .get(&format!("{}/jobs", agent_base(ctx, &client, &agent)?))
                .map_err(api)?;
            ctx.out.table(
                &rows,
                &[
                    ("id", "id"),
                    ("name", "name"),
                    ("enabled", "enabled"),
                    ("next", "nextAt"),
                    ("last", "lastFireAt"),
                    ("outcome", "lastOutcome"),
                    ("paused", "pausedReason"),
                ],
                "No jobs.",
            );
        }
        JobCmd::Get { agent, job } => {
            let v = client.get(&job_path(&agent, &job)?).map_err(api)?;
            ctx.out.value(&v);
        }
        JobCmd::Run { agent, job } => {
            let v = client
                .post(
                    &format!("{}:run", job_path(&agent, &job)?),
                    Some(&json!({})),
                )
                .map_err(api)?;
            ctx.out.done(&v, &format!("✓ Started {job}"));
        }
        JobCmd::Pause { agent, job } => {
            let v = client
                .post(&format!("{}:pause", job_path(&agent, &job)?), None)
                .map_err(api)?;
            ctx.out.done(&v, &format!("✓ Paused {job}"));
        }
        JobCmd::Resume { agent, job } => {
            let v = client
                .post(&format!("{}:resume", job_path(&agent, &job)?), None)
                .map_err(api)?;
            ctx.out.done(&v, &format!("✓ Resumed {job}"));
        }
        JobCmd::Fires { agent, job, limit } => {
            let page = client
                .get_q(
                    &format!("{}/fires", job_path(&agent, &job)?),
                    &[("limit".into(), limit.to_string())],
                )
                .map_err(api)?;
            ctx.out.table(
                &page.data,
                &[
                    ("id", "id"),
                    ("reason", "reason"),
                    ("outcome", "outcome"),
                    ("started", "startedAt"),
                    ("ms", "durationMs"),
                    ("error", "error"),
                ],
                "No fires yet.",
            );
        }
        JobCmd::Delete { agent, job, yes } => {
            let path = job_path(&agent, &job)?;
            if !yes && !confirm(&format!("Delete job {job}?"))? {
                return Err(usage("Not deleted."));
            }
            let v = client.delete(&path).map_err(api)?;
            ctx.out.done(&v, &format!("✓ Deleted {job}"));
        }
    }
    Ok(())
}

/// The datastore's optimistic check: 0 means "create only".
fn version_header(
    req: reqwest::blocking::RequestBuilder,
    v: u64,
) -> reqwest::blocking::RequestBuilder {
    if v == 0 {
        req.header("if-none-match", "*")
    } else {
        req.header("if-match", v.to_string())
    }
}

/// A JSON value from an argument, `@file` or `-` (stdin).
pub fn read_value(arg: &str) -> Result<Value> {
    let text = if arg == "-" {
        let mut s = String::new();
        std::io::stdin().read_to_string(&mut s)?;
        s
    } else if let Some(path) = arg.strip_prefix('@') {
        std::fs::read_to_string(path).with_context(|| format!("could not read {path}"))?
    } else {
        arg.to_string()
    };
    serde_json::from_str(&text).map_err(|e| {
        usage(format!(
            "Not valid JSON: {e}. Quote strings, for example '\"hello\"'."
        ))
    })
}

pub fn run_store(ctx: &mut Ctx, cmd: StoreCmd) -> Result<()> {
    let client = ctx.client()?;
    let store_path = |agent: &str, store: &str| -> Result<String> {
        Ok(format!(
            "{}/datastore/{}",
            agent_base(ctx, &client, agent)?,
            seg(store)
        ))
    };
    match cmd {
        StoreCmd::List { agent } => {
            let rows = client
                .get(&format!("{}/datastore", agent_base(ctx, &client, &agent)?))
                .map_err(api)?;
            ctx.out.table(
                &rows,
                &[
                    ("name", "name"),
                    ("access", "access"),
                    ("items", "itemCount"),
                    ("bytes", "bytes"),
                    ("owner", "owner.name"),
                    ("description", "description"),
                ],
                "No stores.",
            );
        }
        StoreCmd::Items {
            agent,
            store,
            prefix,
            limit,
            cursor,
        } => {
            let mut q = vec![("limit".to_string(), limit.to_string())];
            if let Some(p) = prefix {
                q.push(("prefix".into(), p));
            }
            if let Some(c) = cursor {
                q.push(("cursor".into(), c));
            }
            let page = client
                .get_q(&format!("{}/items", store_path(&agent, &store)?), &q)
                .map_err(api)?;
            if ctx.out.json() {
                ctx.out
                    .value(&json!({ "items": page.data, "cursor": page.cursor }));
            } else {
                ctx.out.table(
                    &page.data,
                    &[
                        ("key", "key"),
                        ("version", "version"),
                        ("updated", "updatedAt"),
                        ("by", "updatedBy"),
                        ("value", "value"),
                    ],
                    "No items.",
                );
                if let Some(c) = page.cursor {
                    eprintln!("More: --cursor {c}");
                }
            }
        }
        StoreCmd::Get { agent, store, key } => {
            let v = client
                .get(&format!(
                    "{}/items/{}",
                    store_path(&agent, &store)?,
                    seg(&key)
                ))
                .map_err(api)?;
            ctx.out.value(&v);
        }
        StoreCmd::Put {
            agent,
            store,
            key,
            value,
            if_version,
        } => {
            let value = read_value(&value)?;
            let path = format!("{}/items/{}", store_path(&agent, &store)?, seg(&key));
            let mut req = client
                .request(reqwest::Method::PUT, &path)
                .json(&json!({ "value": value }));
            if let Some(v) = if_version {
                req = version_header(req, v);
            }
            let v = client.send(req).map_err(api)?.data;
            let n = v.get("version").and_then(|x| x.as_u64()).unwrap_or(0);
            ctx.out
                .done(&v, &format!("✓ Wrote {store}/{key} (version {n})"));
        }
        StoreCmd::Delete {
            agent,
            store,
            key,
            if_version,
        } => {
            let path = format!("{}/items/{}", store_path(&agent, &store)?, seg(&key));
            let mut req = client.request(reqwest::Method::DELETE, &path);
            if let Some(v) = if_version {
                req = version_header(req, v);
            }
            let v = client.send(req).map_err(api)?.data;
            ctx.out.done(&v, &format!("✓ Deleted {store}/{key}"));
        }
        StoreCmd::Export { agent, store } => {
            let req = client.request(
                reqwest::Method::GET,
                &format!("{}/export", store_path(&agent, &store)?),
            );
            let resp = req
                .send()
                .map_err(|e| anyhow::anyhow!("could not reach {}: {e}", client.base()))?;
            if !resp.status().is_success() {
                let status = resp.status();
                let text = resp.text().unwrap_or_default();
                return Err(api(
                    crate::api::parse_response(status, &text, None).unwrap_err()
                ));
            }
            print!("{}", resp.text().unwrap_or_default());
        }
    }
    Ok(())
}
