//! Organization-wide resources: connectors, model keys, Slack, MCP clients,
//! API keys, usage, billing and the audit log.

use anyhow::Result;
use clap::Subcommand;
use serde_json::{json, Value};

use crate::api::seg;
use crate::commands::agent::confirm;
use crate::ctx::{api, usage, Ctx};

#[derive(Debug, Subcommand)]
pub enum ConnectorCmd {
    /// List the organization's MCP connectors
    #[command(alias = "ls")]
    List,
    /// Re-read a connector's tools
    Sync { connector: String },
    /// Remove a connector
    Delete {
        connector: String,
        #[arg(long, short = 'y')]
        yes: bool,
    },
}

#[derive(Debug, Subcommand)]
pub enum ModelKeyCmd {
    /// List the organization's model provider keys (never their values)
    #[command(alias = "ls")]
    List,
    /// Check that a key still works
    Verify { key: String },
}

#[derive(Debug, Subcommand)]
pub enum SlackCmd {
    /// List the Slack workspaces connected to the organization
    Installations,
}

#[derive(Debug, Subcommand)]
pub enum McpCmd {
    /// List the MCP clients (Claude Code, Cursor, …) connected to the organization
    Clients,
    /// List requests from MCP clients waiting for approval
    Approvals,
}

#[derive(Debug, Subcommand)]
pub enum ApiKeyCmd {
    /// List the organization's API keys
    #[command(alias = "ls")]
    List,
    /// Create an API key (its secret is shown once)
    Create {
        /// A label to recognise it by
        label: String,
        /// The role it acts with
        #[arg(long, default_value = "viewer")]
        role: String,
        /// When it stops working (ISO 8601)
        #[arg(long)]
        expires_at: Option<String>,
    },
    /// Revoke an API key
    Revoke {
        key: String,
        #[arg(long, short = 'y')]
        yes: bool,
    },
}

fn org_path(ctx: &Ctx, client: &crate::api::Client) -> Result<String> {
    Ok(format!("/v1/organizations/{}", seg(&ctx.org_id(client)?)))
}

fn rows(v: Value, key: &str) -> Value {
    v.get(key).cloned().unwrap_or(v)
}

pub fn connectors(ctx: &mut Ctx, cmd: ConnectorCmd) -> Result<()> {
    let client = ctx.client()?;
    let base = format!("{}/connectors", org_path(ctx, &client)?);
    match cmd {
        ConnectorCmd::List => {
            let v = rows(client.get(&base).map_err(api)?, "connectors");
            ctx.out.table(
                &v,
                &[
                    ("id", "id"),
                    ("name", "name"),
                    ("url", "url"),
                    ("auth", "authType"),
                    ("status", "status"),
                    ("synced", "toolsSyncedAt"),
                    ("error", "lastError"),
                ],
                "No connectors.",
            );
        }
        ConnectorCmd::Sync { connector } => {
            let v = client
                .post(&format!("{base}/{}/sync", seg(&connector)), None)
                .map_err(api)?;
            ctx.out.done(&v, &format!("✓ Synced {connector}"));
        }
        ConnectorCmd::Delete { connector, yes } => {
            if !yes
                && !confirm(&format!(
                    "Remove connector {connector}? Agents lose its tools."
                ))?
            {
                return Err(usage("Not removed."));
            }
            let v = client
                .delete(&format!("{base}/{}", seg(&connector)))
                .map_err(api)?;
            ctx.out.done(&v, &format!("✓ Removed {connector}"));
        }
    }
    Ok(())
}

pub fn model_keys(ctx: &mut Ctx, cmd: ModelKeyCmd) -> Result<()> {
    let client = ctx.client()?;
    let base = format!("{}/model-keys", org_path(ctx, &client)?);
    match cmd {
        ModelKeyCmd::List => {
            let v = rows(client.get(&base).map_err(api)?, "keys");
            ctx.out.table(
                &v,
                &[
                    ("id", "id"),
                    ("provider", "provider"),
                    ("label", "label"),
                    ("last4", "last4"),
                    ("status", "status"),
                    ("verified", "lastVerifiedAt"),
                ],
                "No model keys.",
            );
        }
        ModelKeyCmd::Verify { key } => {
            let v = client
                .post(&format!("{base}/{}/verify", seg(&key)), None)
                .map_err(api)?;
            ctx.out.done(&v, &format!("✓ {key} works"));
        }
    }
    Ok(())
}

pub fn slack(ctx: &mut Ctx, cmd: SlackCmd) -> Result<()> {
    let client = ctx.client()?;
    match cmd {
        SlackCmd::Installations => {
            let v = rows(
                client
                    .get(&format!("{}/slack/installations", org_path(ctx, &client)?))
                    .map_err(api)?,
                "installations",
            );
            ctx.out.table(
                &v,
                &[
                    ("team", "teamId"),
                    ("name", "teamName"),
                    ("mode", "mode"),
                    ("status", "status"),
                    ("installed", "createdAt"),
                ],
                "No Slack workspace connected.",
            );
        }
    }
    Ok(())
}

pub fn mcp(ctx: &mut Ctx, cmd: McpCmd) -> Result<()> {
    let client = ctx.client()?;
    let base = format!("{}/mcp", org_path(ctx, &client)?);
    match cmd {
        McpCmd::Clients => {
            let v = rows(
                client.get(&format!("{base}/clients")).map_err(api)?,
                "clients",
            );
            ctx.out.table(
                &v,
                &[
                    ("id", "id"),
                    ("name", "name"),
                    ("kind", "kind"),
                    ("all agents", "allAgents"),
                    ("agents", "agents"),
                    ("last used", "lastUsedAt"),
                ],
                "No MCP clients connected.",
            );
        }
        McpCmd::Approvals => {
            let v = rows(
                client.get(&format!("{base}/approvals")).map_err(api)?,
                "approvals",
            );
            ctx.out.table(
                &v,
                &[
                    ("id", "id"),
                    ("tool", "tool"),
                    ("client", "clientName"),
                    ("requested", "requestedAt"),
                ],
                "Nothing waiting for approval.",
            );
        }
    }
    Ok(())
}

pub fn api_keys(ctx: &mut Ctx, cmd: ApiKeyCmd) -> Result<()> {
    let client = ctx.client()?;
    let base = format!("{}/api-keys", org_path(ctx, &client)?);
    match cmd {
        ApiKeyCmd::List => {
            let v = rows(client.get(&base).map_err(api)?, "apiKeys");
            ctx.out.table(
                &v,
                &[
                    ("id", "id"),
                    ("label", "label"),
                    ("prefix", "prefix"),
                    ("last used", "lastUsedAt"),
                    ("expires", "expiresAt"),
                    ("revoked", "revokedAt"),
                    ("created", "createdAt"),
                ],
                "No API keys.",
            );
        }
        ApiKeyCmd::Create {
            label,
            role,
            expires_at,
        } => {
            let mut body = json!({ "label": label, "role": role });
            if let Some(e) = expires_at {
                body["expiresAt"] = json!(e);
            }
            let v = client.post(&base, Some(&body)).map_err(api)?;
            if ctx.out.json() {
                ctx.out.value(&v);
            } else {
                let secret = crate::output::pick(&v, "secret").as_str().unwrap_or("");
                println!("✓ Created API key {label}");
                if !secret.is_empty() {
                    println!("{secret}");
                    eprintln!("This is the only time the key is shown. Store it somewhere safe.");
                } else {
                    ctx.out.value(&v);
                }
            }
        }
        ApiKeyCmd::Revoke { key, yes } => {
            if !yes
                && !confirm(&format!(
                    "Revoke API key {key}? Anything using it stops working."
                ))?
            {
                return Err(usage("Not revoked."));
            }
            let v = client
                .delete(&format!("{base}/{}", seg(&key)))
                .map_err(api)?;
            ctx.out.done(&v, &format!("✓ Revoked {key}"));
        }
    }
    Ok(())
}

pub fn usage_summary(
    ctx: &mut Ctx,
    metric: Option<String>,
    from: Option<String>,
    to: Option<String>,
) -> Result<()> {
    let client = ctx.client()?;
    let mut q = vec![];
    for (k, v) in [("metric", metric), ("from", from), ("to", to)] {
        if let Some(v) = v {
            q.push((k.to_string(), v));
        }
    }
    let page = client
        .get_q(&format!("{}/usage/summary", org_path(ctx, &client)?), &q)
        .map_err(api)?;
    ctx.out.value(&page.data);
    Ok(())
}

pub fn billing_summary(ctx: &mut Ctx) -> Result<()> {
    let client = ctx.client()?;
    let v = client
        .get(&format!("{}/billing/summary", org_path(ctx, &client)?))
        .map_err(api)?;
    ctx.out.value(&v);
    Ok(())
}

pub fn audit(ctx: &mut Ctx, limit: u32, cursor: Option<String>) -> Result<()> {
    let client = ctx.client()?;
    let mut q = vec![("limit".to_string(), limit.to_string())];
    if let Some(c) = cursor {
        q.push(("cursor".into(), c));
    }
    let page = client
        .get_q(&format!("{}/audit", org_path(ctx, &client)?), &q)
        .map_err(api)?;
    let entries = rows(page.data, "auditEntries");
    if ctx.out.json() {
        ctx.out
            .value(&json!({ "auditEntries": entries, "cursor": page.cursor }));
        return Ok(());
    }
    ctx.out.table(
        &entries,
        &[
            ("when", "occurredAt"),
            ("actor", "actorId"),
            ("event", "eventType"),
            ("subject", "subject.name"),
            ("description", "description"),
        ],
        "No audit entries.",
    );
    if let Some(c) = page.cursor {
        eprintln!("More: --cursor {c}");
    }
    Ok(())
}
