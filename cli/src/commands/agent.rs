//! `desky agent …` and `desky run …`.

use anyhow::Result;
use clap::Subcommand;
use serde_json::json;

use crate::api::seg;
use crate::ctx::{api, resolve_agent, usage, Ctx};

#[derive(Debug, Subcommand)]
pub enum AgentCmd {
    /// List the organization's agents
    #[command(alias = "ls")]
    List,
    /// Show an agent's configuration (draft and published)
    Get {
        /// The agent: its id (prj_…) or name
        agent: String,
    },
    /// List the templates a new agent can start from
    Templates,
    /// Create an agent (a draft with no tools and no channels)
    Create {
        name: String,
        /// A template id from `desky agent templates`
        #[arg(long)]
        template: Option<String>,
    },
    /// Delete an agent
    Delete {
        agent: String,
        /// Do not ask for confirmation
        #[arg(long, short = 'y')]
        yes: bool,
    },
    /// List an agent's configuration versions
    Versions { agent: String },
    /// Publish an agent's draft
    Publish { agent: String },
    /// Make an earlier published version live again
    Rollback { agent: String, version: u32 },
    /// Send a message to an agent's draft in the test chat (playground)
    Ask {
        agent: String,
        /// The message
        message: String,
    },
}

#[derive(Debug, Subcommand)]
pub enum RunCmd {
    /// List recent runs, for the organization or one agent
    #[command(alias = "ls")]
    List {
        /// Only this agent's runs
        #[arg(long)]
        agent: Option<String>,
        #[arg(long, default_value_t = 20)]
        limit: u32,
        /// Older than this run (paging)
        #[arg(long)]
        before: Option<String>,
    },
    /// Show one run with its steps
    Get { run: String },
}

fn org_path(org: &str) -> String {
    format!("/v1/organizations/{}", seg(org))
}

pub fn bot_path(org: &str, agent: &str) -> String {
    format!("{}/projects/{}/bot", org_path(org), seg(agent))
}

pub fn confirm(prompt: &str) -> Result<bool> {
    use std::io::{BufRead, IsTerminal, Write};
    if !std::io::stdin().is_terminal() {
        return Err(usage(format!(
            "{prompt} Pass --yes to confirm when not in a terminal."
        )));
    }
    eprint!("{prompt} [y/N] ");
    std::io::stderr().flush()?;
    let mut line = String::new();
    std::io::stdin().lock().read_line(&mut line)?;
    Ok(matches!(
        line.trim().to_ascii_lowercase().as_str(),
        "y" | "yes"
    ))
}

pub fn run(ctx: &mut Ctx, cmd: AgentCmd) -> Result<()> {
    let client = ctx.client()?;
    let org = ctx.org_id(&client)?;
    match cmd {
        AgentCmd::List => {
            let rows = client
                .get(&format!("{}/agents", org_path(&org)))
                .map_err(api)?;
            ctx.out.table(
                &rows,
                &[
                    ("id", "id"),
                    ("name", "name"),
                    ("status", "status"),
                    ("version", "publishedVersion"),
                    ("unpublished", "hasUnpublishedChanges"),
                    ("tools", "toolsGranted"),
                    ("runs/week", "runsThisWeek"),
                ],
                "No agents yet. Create one with `desky agent create <name>`.",
            );
        }
        AgentCmd::Get { agent } => {
            let id = resolve_agent(&client, &org, &agent)?;
            let bot = client.get(&bot_path(&org, &id)).map_err(api)?;
            ctx.out.value(&bot);
        }
        AgentCmd::Templates => {
            let rows = client
                .get(&format!("{}/agent-templates", org_path(&org)))
                .map_err(api)?;
            ctx.out.table(
                &rows,
                &[
                    ("id", "id"),
                    ("name", "name"),
                    ("tools", "tools"),
                    ("description", "description"),
                ],
                "No templates.",
            );
        }
        AgentCmd::Create { name, template } => {
            let mut body = json!({ "name": name });
            if let Some(t) = template {
                body["template"] = json!(t);
            }
            let created = client
                .post(&format!("{}/agents", org_path(&org)), Some(&body))
                .map_err(api)?;
            let id = created
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            ctx.out.done(&created, &format!("✓ Created {name} ({id}) as a draft. Add tools and channels in the console, then `desky agent publish {id}`."));
        }
        AgentCmd::Delete { agent, yes } => {
            let id = resolve_agent(&client, &org, &agent)?;
            if !yes
                && !confirm(&format!(
                    "Delete agent {agent} ({id})? This cannot be undone."
                ))?
            {
                return Err(usage("Not deleted."));
            }
            let out = client
                .delete(&format!("{}/agents/{}", org_path(&org), seg(&id)))
                .map_err(api)?;
            ctx.out.done(&out, &format!("✓ Deleted {agent}"));
        }
        AgentCmd::Versions { agent } => {
            let id = resolve_agent(&client, &org, &agent)?;
            let rows = client
                .get(&format!("{}/versions", bot_path(&org, &id)))
                .map_err(api)?;
            let rows = rows.get("versions").cloned().unwrap_or(rows);
            ctx.out.table(
                &rows,
                &[
                    ("version", "version"),
                    ("status", "status"),
                    ("model", "modelRef"),
                    ("published", "publishedAt"),
                    ("updated", "updatedAt"),
                ],
                "No versions.",
            );
        }
        AgentCmd::Publish { agent } => {
            let id = resolve_agent(&client, &org, &agent)?;
            let v = client
                .post(&format!("{}/publish", bot_path(&org, &id)), None)
                .map_err(api)?;
            let n = v.get("version").and_then(|x| x.as_u64()).unwrap_or(0);
            ctx.out
                .done(&v, &format!("✓ Published {agent} as version {n}"));
        }
        AgentCmd::Rollback { agent, version } => {
            let id = resolve_agent(&client, &org, &agent)?;
            let v = client
                .post(
                    &format!("{}/rollback", bot_path(&org, &id)),
                    Some(&json!({ "version": version })),
                )
                .map_err(api)?;
            ctx.out
                .done(&v, &format!("✓ {agent} is live on version {version} again"));
        }
        AgentCmd::Ask { agent, message } => {
            let id = resolve_agent(&client, &org, &agent)?;
            let v = client
                .post(
                    &format!("{}/playground", bot_path(&org, &id)),
                    Some(&json!({ "messages": [{ "role": "user", "content": message }] })),
                )
                .map_err(api)?;
            if ctx.out.json() {
                ctx.out.value(&v);
            } else {
                println!(
                    "{}",
                    v.get("reply").and_then(|r| r.as_str()).unwrap_or_default()
                );
            }
        }
    }
    Ok(())
}

pub fn run_runs(ctx: &mut Ctx, cmd: RunCmd) -> Result<()> {
    let client = ctx.client()?;
    let org = ctx.org_id(&client)?;
    match cmd {
        RunCmd::List {
            agent,
            limit,
            before,
        } => {
            let path = match &agent {
                Some(a) => format!(
                    "{}/projects/{}/runs",
                    org_path(&org),
                    seg(&resolve_agent(&client, &org, a)?)
                ),
                None => format!("{}/runs", org_path(&org)),
            };
            let mut q = vec![("limit".to_string(), limit.to_string())];
            if let Some(b) = before {
                q.push(("before".into(), b));
            }
            let page = client.get_q(&path, &q).map_err(api)?;
            let rows = page.data.get("runs").cloned().unwrap_or(page.data);
            ctx.out.table(
                &rows,
                &[
                    ("id", "id"),
                    ("agent", "projectId"),
                    ("source", "source"),
                    ("status", "status"),
                    ("model", "model"),
                    ("tokens in", "tokensIn"),
                    ("tokens out", "tokensOut"),
                    ("started", "startedAt"),
                ],
                "No runs.",
            );
        }
        RunCmd::Get { run } => {
            let v = client
                .get(&format!("{}/runs/{}", org_path(&org), seg(&run)))
                .map_err(api)?;
            ctx.out.value(&v);
        }
    }
    Ok(())
}
