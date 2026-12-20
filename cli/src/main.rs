//! desky — the Desky command-line client.
//!
//! Sign in once with `desky login` (your browser approves it), then manage
//! agents, runs, jobs, datastores, connectors and more over the Desky API.
//! `desky api` reaches any endpoint the CLI has no command for yet.

mod api;
mod commands;
mod config;
mod ctx;
mod output;

use std::process::ExitCode;

use clap::{CommandFactory, Parser, Subcommand};

use commands::agent::{AgentCmd, RunCmd};
use commands::auth::{AuthCmd, LoginArgs};
use commands::data::{JobCmd, StoreCmd};
use commands::org::OrgCmd;
use commands::org_resources::{ApiKeyCmd, ConnectorCmd, McpCmd, ModelKeyCmd, SlackCmd};
use commands::relay::RelayCmd;
use ctx::{Ctx, Exit, EXIT_ERROR};
use output::{Mode, Out};

const AFTER_HELP: &str = "\
Getting started:
  desky login                 Sign in (your browser opens Desky to approve)
  desky org use <org>         Choose the organization to work in
  desky agent list            See your agents

Environment:
  DESKY_TOKEN       Use this token instead of the stored sign-in (CI, scripts)
  DESKY_API_URL     The API (default https://api.desky.work)
  DESKY_ORG         The organization (id, slug or name)
  DESKY_CONFIG_DIR  Where settings and the sign-in are kept

Exit codes: 0 ok, 1 error, 2 usage, 3 not signed in, 4 API error, 5 no organization.
Docs: https://desky.work/cli";

#[derive(Debug, Parser)]
#[command(name = "desky", version, about = "The Desky command-line client", after_help = AFTER_HELP)]
struct Cli {
    /// Print JSON instead of tables
    #[arg(long, global = true)]
    json: bool,
    /// The Desky API to use
    #[arg(long, global = true, env = "DESKY_API_URL", value_name = "URL")]
    api_url: Option<String>,
    /// The organization to act in (id, slug or name)
    #[arg(long, global = true, env = "DESKY_ORG", value_name = "ORG")]
    org: Option<String>,
    #[command(subcommand)]
    command: Cmd,
}

#[derive(Debug, Subcommand)]
enum Cmd {
    /// Sign in to Desky in your browser (same as `desky auth login`)
    Login(LoginArgs),
    /// Sign out (same as `desky auth logout`)
    Logout,
    /// Show who you are signed in as (same as `desky auth status`)
    Whoami,
    /// Sign in, sign out, and see your session
    #[command(subcommand)]
    Auth(AuthCmd),
    /// Organizations: list, choose, members
    #[command(subcommand, alias = "orgs")]
    Org(OrgCmd),
    /// Agents: list, create, publish, roll back, try in the playground
    #[command(subcommand, alias = "agents")]
    Agent(AgentCmd),
    /// Agent runs and their steps
    #[command(subcommand, alias = "runs")]
    Run(RunCmd),
    /// An agent's scheduled and triggered jobs
    #[command(subcommand, alias = "jobs")]
    Job(JobCmd),
    /// An agent's datastore: stores and items
    #[command(subcommand, alias = "stores")]
    Store(StoreCmd),
    /// The organization's MCP connectors (tools for agents)
    #[command(subcommand, alias = "connectors")]
    Connector(ConnectorCmd),
    /// Model provider keys
    #[command(subcommand, name = "model-key", alias = "model-keys")]
    ModelKey(ModelKeyCmd),
    /// Slack workspaces
    #[command(subcommand)]
    Slack(SlackCmd),
    /// MCP clients connected to your agents, and their approvals
    #[command(subcommand)]
    Mcp(McpCmd),
    /// Claude sessions' relays in Slack, and waiting for answers
    #[command(subcommand, alias = "relays")]
    Relay(RelayCmd),
    /// The organization's API keys
    #[command(subcommand, name = "api-key", alias = "api-keys")]
    ApiKey(ApiKeyCmd),
    /// Usage summary
    Usage {
        #[arg(long)]
        metric: Option<String>,
        /// From (ISO 8601)
        #[arg(long)]
        from: Option<String>,
        /// To (ISO 8601)
        #[arg(long)]
        to: Option<String>,
    },
    /// Billing summary: plan, subscription, entitlements
    Billing,
    /// The organization's audit log
    Audit {
        #[arg(long, default_value_t = 50)]
        limit: u32,
        #[arg(long)]
        cursor: Option<String>,
    },
    /// Call any Desky API endpoint
    Api(commands::raw::ApiArgs),
    /// Print a shell completion script (bash, zsh, fish, powershell, elvish)
    Completion { shell: clap_complete::Shell },
}

fn run(cli: Cli) -> anyhow::Result<()> {
    let out = Out {
        mode: if cli.json { Mode::Json } else { Mode::Human },
    };
    if let Cmd::Completion { shell } = cli.command {
        clap_complete::generate(shell, &mut Cli::command(), "desky", &mut std::io::stdout());
        return Ok(());
    }
    let mut ctx = Ctx::new(config::Store::open()?, out, cli.api_url, cli.org)?;
    match cli.command {
        Cmd::Login(a) => commands::auth::login(&mut ctx, a),
        Cmd::Logout => commands::auth::logout(&mut ctx),
        Cmd::Whoami => commands::auth::run(&mut ctx, AuthCmd::Status),
        Cmd::Auth(c) => commands::auth::run(&mut ctx, c),
        Cmd::Org(c) => commands::org::run(&mut ctx, c),
        Cmd::Agent(c) => commands::agent::run(&mut ctx, c),
        Cmd::Run(c) => commands::agent::run_runs(&mut ctx, c),
        Cmd::Job(c) => commands::data::run_jobs(&mut ctx, c),
        Cmd::Store(c) => commands::data::run_store(&mut ctx, c),
        Cmd::Connector(c) => commands::org_resources::connectors(&mut ctx, c),
        Cmd::ModelKey(c) => commands::org_resources::model_keys(&mut ctx, c),
        Cmd::Slack(c) => commands::org_resources::slack(&mut ctx, c),
        Cmd::Mcp(c) => commands::org_resources::mcp(&mut ctx, c),
        Cmd::Relay(c) => commands::relay::run(&mut ctx, c),
        Cmd::ApiKey(c) => commands::org_resources::api_keys(&mut ctx, c),
        Cmd::Usage { metric, from, to } => {
            commands::org_resources::usage_summary(&mut ctx, metric, from, to)
        }
        Cmd::Billing => commands::org_resources::billing_summary(&mut ctx),
        Cmd::Audit { limit, cursor } => commands::org_resources::audit(&mut ctx, limit, cursor),
        Cmd::Api(a) => commands::raw::run(&mut ctx, a),
        Cmd::Completion { .. } => unreachable!(),
    }
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    let json = cli.json;
    match run(cli) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            let (code, message) = match e.downcast_ref::<Exit>() {
                Some(x) => (x.code, x.message.clone()),
                None => (EXIT_ERROR, format!("{e:#}")),
            };
            if json {
                eprintln!(
                    "{}",
                    serde_json::json!({ "error": { "message": message, "exitCode": code } })
                );
            } else {
                eprintln!("error: {message}");
            }
            ExitCode::from(u8::try_from(code).unwrap_or(1))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_command_line_is_well_formed() {
        Cli::command().debug_assert();
    }
}
