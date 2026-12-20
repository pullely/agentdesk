//! `desky relay …`: the Claude relays of the organization, and a blocking wait.
//!
//! `desky relay wait <rly_…>` is for a Claude session (Claude Code, or any
//! agent that can run shell commands in the background). Instead of polling
//! the MCP `wait` tool and handing over to scheduled checks after ten minutes,
//! the session runs this command in the background: it holds the connection
//! open, server-side, 25 seconds at a time, and exits the moment someone
//! replies or clicks, printing the answers as JSON. Answers it prints count as
//! delivered, exactly as the MCP `wait` tool's do.

use std::thread::sleep;
use std::time::{Duration, Instant};

use anyhow::Result;
use clap::Subcommand;
use serde_json::{json, Value};

use crate::api::seg;
use crate::ctx::{api, Ctx};

#[derive(Debug, Subcommand)]
pub enum RelayCmd {
    /// List the organization's relays (Claude sessions' Slack threads)
    #[command(alias = "ls")]
    List,
    /// Wait until someone answers in a relay's thread, then print the answers as JSON and exit
    Wait {
        /// The relay id (rly_…) that relay_start returned
        relay: String,
        /// Only answers after this cursor (default: answers not yet delivered)
        #[arg(long)]
        cursor: Option<String>,
        /// Give up after this many seconds (default: wait until an answer or the relay ends)
        #[arg(long, value_name = "SECONDS")]
        timeout: Option<u64>,
    },
}

pub fn run(ctx: &mut Ctx, cmd: RelayCmd) -> Result<()> {
    let client = ctx.client()?;
    let org = ctx.org_id(&client)?;
    let base = format!("/v1/organizations/{}/mcp/relays", seg(&org));
    match cmd {
        RelayCmd::List => {
            let rows = client.get(&base).map_err(api)?;
            ctx.out.table(
                &rows,
                &[
                    ("id", "id"),
                    ("title", "title"),
                    ("status", "status"),
                    ("agent", "agentName"),
                    ("client", "clientName"),
                    ("open questions", "openQuestions"),
                    ("last activity", "lastActivityAt"),
                ],
                "No relays.",
            );
        }
        RelayCmd::Wait {
            relay,
            cursor,
            timeout,
        } => {
            let path = format!("{base}/{}/events", seg(&relay));
            let deadline = timeout.map(|s| Instant::now() + Duration::from_secs(s));
            let mut cursor = cursor;
            let mut failures = 0u32;
            loop {
                let hold = match deadline {
                    Some(d) => {
                        let left = d.saturating_duration_since(Instant::now()).as_secs();
                        if left == 0 {
                            ctx.out.value(&json!({ "relay": relay, "events": [], "cursor": cursor, "timedOut": true }));
                            return Ok(());
                        }
                        left.min(25)
                    }
                    None => 25,
                };
                let mut q = vec![("hold".to_string(), hold.to_string())];
                if let Some(c) = &cursor {
                    q.push(("cursor".into(), c.clone()));
                }
                let got = match client.get_q(&path, &q) {
                    Ok(p) => {
                        failures = 0;
                        p.data
                    }
                    Err(e) if e.status == 0 || e.status >= 500 || e.status == 429 => {
                        failures += 1;
                        if failures >= 6 {
                            return Err(api(e));
                        }
                        sleep(Duration::from_secs(u64::from(failures.min(5)) * 2));
                        continue;
                    }
                    Err(e) => return Err(api(e)),
                };
                let events = got
                    .get("events")
                    .and_then(Value::as_array)
                    .map(|a| a.len())
                    .unwrap_or(0);
                let status = got
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("open")
                    .to_string();
                if events > 0 || (status != "open" && status != "paused") {
                    ctx.out.value(&got);
                    return Ok(());
                }
                if let Some(c) = got.get("cursor").and_then(Value::as_str) {
                    cursor = Some(c.to_string());
                }
            }
        }
    }
    Ok(())
}
