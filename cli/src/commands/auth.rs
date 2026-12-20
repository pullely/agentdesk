//! `desky login`, `logout`, `auth status`, `auth token`.
//!
//! Sign-in is a device grant (RFC 8628), the same shape the orun CLI uses with
//! Orunbase: the CLI asks Desky for a code, opens the console's /cli page,
//! you check the code and approve it there, and the CLI's poll receives a
//! session of its own. `--with-token` reads a token from stdin instead (CI).

use std::io::{IsTerminal, Read};
use std::thread::sleep;
use std::time::{Duration, Instant};

use anyhow::{anyhow, Result};
use clap::{Args, Subcommand};
use serde_json::{json, Value};

use crate::config::{Credentials, UserRef};
use crate::ctx::{api, not_signed_in, usage, Ctx, Exit, EXIT_ERROR};

#[derive(Debug, Subcommand)]
pub enum AuthCmd {
    /// Sign in to Desky in your browser
    Login(LoginArgs),
    /// Sign out and forget the stored sign-in
    Logout,
    /// Show who you are signed in as
    Status,
    /// Print the stored token (for scripts; keep it secret)
    Token,
}

#[derive(Debug, Args, Default)]
pub struct LoginArgs {
    /// Do not open a browser; print the link to open yourself
    #[arg(long)]
    pub no_browser: bool,
    /// Read a token (a session token or an API key) from stdin instead of using the browser
    #[arg(long)]
    pub with_token: bool,
    /// The console to approve on (default: follows the API URL)
    #[arg(long, value_name = "URL")]
    pub console_url: Option<String>,
}

pub fn run(ctx: &mut Ctx, cmd: AuthCmd) -> Result<()> {
    match cmd {
        AuthCmd::Login(a) => login(ctx, a),
        AuthCmd::Logout => logout(ctx),
        AuthCmd::Status => status(ctx),
        AuthCmd::Token => token(ctx),
    }
}

fn hostname() -> Option<String> {
    gethostname::gethostname()
        .into_string()
        .ok()
        .filter(|h| !h.is_empty())
}

pub fn login(ctx: &mut Ctx, a: LoginArgs) -> Result<()> {
    if let Some(c) = &a.console_url {
        ctx.cfg.console_url = Some(crate::config::normalize_url(c));
    }
    let api_url = ctx.api_url();
    if a.with_token {
        let mut token = String::new();
        std::io::stdin().read_to_string(&mut token)?;
        let token = token.trim().to_string();
        if token.is_empty() {
            return Err(usage(
                "No token on stdin. Example: echo \"$DESKY_TOKEN\" | desky login --with-token",
            ));
        }
        return finish(ctx, &api_url, token, None, None);
    }

    let anon = ctx.anon()?;
    let started = anon
        .post(
            "/v1/auth/cli/device/start",
            Some(&json!({ "clientName": format!("desky {}", env!("CARGO_PKG_VERSION")), "host": hostname() })),
        )
        .map_err(api)?;
    let s = |k: &str| started.get(k).and_then(|v| v.as_str()).map(String::from);
    let device_code =
        s("deviceCode").ok_or_else(|| anyhow!("Desky did not return a sign-in code"))?;
    let user_code = s("userCode").unwrap_or_default();
    let console = ctx.console_url();
    let link = s("verificationUriComplete")
        .filter(|_| ctx.cfg.console_url.is_none())
        .unwrap_or_else(|| format!("{console}/cli?code={user_code}"));
    let mut interval = started
        .get("interval")
        .and_then(|v| v.as_u64())
        .unwrap_or(5)
        .max(1);
    let expires_in = started
        .get("expiresIn")
        .and_then(|v| v.as_u64())
        .unwrap_or(600);

    eprintln!("Your sign-in code: {user_code}");
    eprintln!();
    let opened =
        !a.no_browser && std::io::stderr().is_terminal() && open::that_detached(&link).is_ok();
    if opened {
        eprintln!("Opened {link}");
        eprintln!("Check that the page shows the same code, then press Approve.");
    } else {
        eprintln!("Open this link and approve the code:");
        eprintln!("  {link}");
    }
    eprintln!("Waiting for approval…");

    let deadline = Instant::now() + Duration::from_secs(expires_in + 5);
    let mut failures = 0;
    loop {
        if Instant::now() >= deadline {
            return Err(anyhow!(Exit {
                code: EXIT_ERROR,
                message: "The sign-in code expired. Run `desky login` again.".into()
            }));
        }
        sleep(Duration::from_secs(interval));
        let polled = match anon.post(
            "/v1/auth/cli/device/poll",
            Some(&json!({ "deviceCode": device_code })),
        ) {
            Ok(v) => {
                failures = 0;
                v
            }
            // A dropped connection must not end an otherwise healthy sign-in.
            Err(e) if e.status == 0 || e.status >= 500 => {
                failures += 1;
                if failures >= 4 {
                    return Err(api(e));
                }
                continue;
            }
            Err(e) => return Err(api(e)),
        };
        match polled.get("status").and_then(|v| v.as_str()).unwrap_or("") {
            "pending" => {
                if let Some(i) = polled.get("interval").and_then(|v| v.as_u64()) {
                    interval = i.max(1);
                }
            }
            "denied" => {
                return Err(anyhow!(Exit {
                    code: EXIT_ERROR,
                    message: "The sign-in was denied in the console.".into()
                }))
            }
            "expired" => {
                return Err(anyhow!(Exit {
                    code: EXIT_ERROR,
                    message: "The sign-in code expired. Run `desky login` again.".into()
                }))
            }
            "complete" => {
                let token = polled
                    .get("token")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string();
                let expires = polled
                    .get("expiresAt")
                    .and_then(|v| v.as_str())
                    .map(String::from);
                return finish(ctx, &api_url, token, expires, polled.get("user").cloned());
            }
            other => return Err(anyhow!("Unexpected sign-in status: {other}")),
        }
    }
}

fn user_ref(user: &Value) -> Option<UserRef> {
    let id = user.get("id")?.as_str()?.to_string();
    Some(UserRef {
        id,
        email: user.get("email").and_then(|v| v.as_str()).map(String::from),
        display_name: user
            .get("displayName")
            .and_then(|v| v.as_str())
            .map(String::from),
    })
}

/// Check the token, store it, and pick an organization when there is only one.
fn finish(
    ctx: &mut Ctx,
    api_url: &str,
    token: String,
    expires_at: Option<String>,
    user: Option<Value>,
) -> Result<()> {
    let client = crate::api::Client::new(api_url, Some(token.clone()))?;
    // A session token resolves to a person; an API key has no session but can list orgs.
    let user = match user {
        Some(u) => Some(u),
        None => match client.get("/v1/auth/session") {
            Ok(s) => s.get("user").cloned(),
            Err(e) if e.status == 401 => {
                client.get("/v1/organizations").map_err(api)?;
                None
            }
            Err(e) => return Err(api(e)),
        },
    };
    let orgs = crate::ctx::list_orgs(&client)?;
    ctx.store.save_credentials(&Credentials {
        api_url: api_url.to_string(),
        token,
        expires_at,
        user: user.as_ref().and_then(user_ref),
    })?;
    if ctx.cfg.api_url.as_deref() != Some(api_url) && api_url != crate::config::DEFAULT_API_URL {
        ctx.cfg.api_url = Some(api_url.to_string());
    }
    let still_member = ctx.cfg.org.as_ref().is_some_and(|o| {
        orgs.iter()
            .any(|x| x.get("id").and_then(|v| v.as_str()) == Some(&o.id))
    });
    if !still_member {
        ctx.cfg.org = if orgs.len() == 1 {
            Some(crate::ctx::org_ref(&orgs[0]))
        } else {
            None
        };
    }
    ctx.save_config()?;

    let who = user
        .as_ref()
        .and_then(|u| u.get("email").and_then(|v| v.as_str()).map(String::from))
        .unwrap_or_else(|| "an API key".into());
    let org_line = match &ctx.cfg.org {
        Some(o) => format!(
            "Organization: {}",
            o.slug.clone().or(o.name.clone()).unwrap_or(o.id.clone())
        ),
        None if orgs.is_empty() => {
            "You are in no organization yet. Create one in the console.".into()
        }
        None => "Choose an organization with `desky org use <org>` (see `desky org list`).".into(),
    };
    ctx.out.done(
        &json!({ "signedIn": true, "apiUrl": api_url, "user": user, "organizations": orgs.len(), "org": ctx.cfg.org }),
        &format!("✓ Signed in to {api_url} as {who}\n{org_line}"),
    );
    Ok(())
}

pub fn logout(ctx: &mut Ctx) -> Result<()> {
    let token = ctx.store.credentials()?.map(|c| (c.api_url, c.token));
    if let Some((api_url, token)) = token {
        // Revoke the session server-side; an API key or an already-expired
        // session answers 401, which still means it no longer works here.
        if token.starts_with("sps_ses_") {
            let client = crate::api::Client::new(&api_url, Some(token))?;
            if let Err(e) = client.post("/v1/auth/logout", None) {
                if e.status != 401 && !ctx.out.json() {
                    eprintln!("warning: could not revoke the session on the server: {e}");
                }
            }
        }
    }
    let removed = ctx.store.clear_credentials()?;
    ctx.out.done(
        &json!({ "signedOut": removed }),
        if removed {
            "✓ Signed out"
        } else {
            "You were not signed in."
        },
    );
    Ok(())
}

fn status(ctx: &mut Ctx) -> Result<()> {
    let client = ctx.client()?;
    let from_env = std::env::var("DESKY_TOKEN")
        .ok()
        .filter(|t| !t.trim().is_empty())
        .is_some();
    let session = match client.get("/v1/auth/session") {
        Ok(s) => Some(s),
        Err(e) if e.status == 401 => {
            // API keys have no session; they still work if they can list orgs.
            client.get("/v1/organizations").map_err(api)?;
            None
        }
        Err(e) => return Err(api(e)),
    };
    let user = session.as_ref().and_then(|s| s.get("user")).cloned();
    let expires = session
        .as_ref()
        .and_then(|s| s.pointer("/session/expiresAt"))
        .cloned();
    let v = json!({
        "apiUrl": client.base(),
        "user": user,
        "sessionExpiresAt": expires,
        "tokenSource": if from_env { "DESKY_TOKEN" } else { "stored" },
        "org": ctx.cfg.org,
        "configDir": ctx.store.dir().display().to_string(),
    });
    if ctx.out.json() {
        ctx.out.value(&v);
        return Ok(());
    }
    let who = user
        .as_ref()
        .and_then(|u| u.get("email").and_then(|e| e.as_str()))
        .map(|e| format!("Signed in as {e}"))
        .unwrap_or_else(|| "Signed in with an API key".into());
    println!("✓ {who} on {}", client.base());
    if let Some(e) = expires.as_ref().and_then(|e| e.as_str()) {
        println!("  Session expires {e}");
    }
    if from_env {
        println!("  Token from DESKY_TOKEN");
    }
    match &ctx.cfg.org {
        Some(o) => println!(
            "  Organization: {} ({})",
            o.slug.clone().or(o.name.clone()).unwrap_or_default(),
            o.id
        ),
        None => println!("  No organization chosen: `desky org use <org>`"),
    }
    Ok(())
}

fn token(ctx: &mut Ctx) -> Result<()> {
    match ctx.token()? {
        Some(t) => {
            println!("{t}");
            Ok(())
        }
        None => Err(not_signed_in()),
    }
}
