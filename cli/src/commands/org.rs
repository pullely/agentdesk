//! `desky org …`: list, choose and inspect organizations.

use anyhow::Result;
use clap::Subcommand;
use serde_json::{json, Value};

use crate::api::seg;
use crate::ctx::{api, list_orgs, resolve_org, Ctx};

#[derive(Debug, Subcommand)]
pub enum OrgCmd {
    /// List the organizations you belong to
    #[command(alias = "ls")]
    List,
    /// Choose the organization later commands use
    Use {
        /// Its id (org_…), slug or name
        org: String,
    },
    /// Show the organization in use
    Current,
    /// List the members of the organization
    Members,
}

pub fn run(ctx: &mut Ctx, cmd: OrgCmd) -> Result<()> {
    let client = ctx.client()?;
    match cmd {
        OrgCmd::List => {
            let orgs = Value::Array(list_orgs(&client)?);
            let current = ctx.cfg.org.as_ref().map(|o| o.id.clone());
            let marked: Vec<Value> = orgs
                .as_array()
                .unwrap()
                .iter()
                .map(|o| {
                    let mut o = o.clone();
                    let here = o.get("id").and_then(|v| v.as_str()) == current.as_deref();
                    o["current"] = json!(here);
                    o
                })
                .collect();
            ctx.out.table(
                &Value::Array(marked),
                &[
                    ("id", "id"),
                    ("slug", "slug"),
                    ("name", "name"),
                    ("current", "current"),
                ],
                "You are in no organization yet.",
            );
        }
        OrgCmd::Use { org } => {
            let o = resolve_org(&client, &org)?;
            ctx.cfg.org = Some(o.clone());
            ctx.save_config()?;
            ctx.out.done(
                &json!(o),
                &format!(
                    "✓ Using {} ({})",
                    o.slug.clone().or(o.name.clone()).unwrap_or_default(),
                    o.id
                ),
            );
        }
        OrgCmd::Current => {
            let id = ctx.org_id(&client)?;
            let data = client
                .get(&format!("/v1/organizations/{}", seg(&id)))
                .map_err(api)?;
            let org = data.get("organization").cloned().unwrap_or(data);
            ctx.out.record(
                &org,
                &[
                    ("id", "id"),
                    ("slug", "slug"),
                    ("name", "name"),
                    ("created", "createdAt"),
                ],
            );
        }
        OrgCmd::Members => {
            let id = ctx.org_id(&client)?;
            let data = client
                .get(&format!("/v1/organizations/{}/members", seg(&id)))
                .map_err(api)?;
            let rows = data.get("members").cloned().unwrap_or(data);
            ctx.out.table(
                &rows,
                &[
                    ("member", "id"),
                    ("subject", "subjectId"),
                    ("role", "roles.0.role"),
                    ("status", "status"),
                    ("joined", "joinedAt"),
                ],
                "No members.",
            );
        }
    }
    Ok(())
}
