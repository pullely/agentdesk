//! End to end: the real `desky` binary against a small fake Desky API.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::process::{Command, Output};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;

use serde_json::{json, Value};

const TOKEN: &str = "sps_ses_00112233445566778899aabbccddeeff.secret";
const DEVICE: &str = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";

#[derive(Default)]
struct State {
    polls: AtomicUsize,
    relay_calls: AtomicUsize,
    seen: Mutex<Vec<String>>,
}

struct Req {
    method: String,
    path: String,
    query: String,
    auth: Option<String>,
    body: Value,
}

fn read_req(stream: &mut TcpStream) -> Option<Req> {
    let mut reader = BufReader::new(stream.try_clone().ok()?);
    let mut line = String::new();
    reader.read_line(&mut line).ok()?;
    let mut parts = line.split_whitespace();
    let method = parts.next()?.to_string();
    let target = parts.next()?.to_string();
    let (path, query) = target
        .split_once('?')
        .map(|(p, q)| (p.to_string(), q.to_string()))
        .unwrap_or((target, String::new()));
    let mut len = 0usize;
    let mut auth = None;
    loop {
        let mut h = String::new();
        reader.read_line(&mut h).ok()?;
        let h = h.trim_end();
        if h.is_empty() {
            break;
        }
        let (k, v) = h.split_once(':')?;
        match k.to_ascii_lowercase().as_str() {
            "content-length" => len = v.trim().parse().ok()?,
            "authorization" => auth = Some(v.trim().trim_start_matches("Bearer ").to_string()),
            _ => {}
        }
    }
    let mut buf = vec![0; len];
    reader.read_exact(&mut buf).ok()?;
    let body = serde_json::from_slice(&buf).unwrap_or(Value::Null);
    Some(Req {
        method,
        path,
        query,
        auth,
        body,
    })
}

fn respond(stream: &mut TcpStream, status: u16, body: Value) {
    let text = body.to_string();
    let _ = write!(
        stream,
        "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{text}",
        text.len()
    );
}

fn ok(data: Value) -> (u16, Value) {
    (
        200,
        json!({ "data": data, "meta": { "requestId": "req_test", "cursor": null } }),
    )
}

fn err(status: u16, code: &str, message: &str) -> (u16, Value) {
    (
        status,
        json!({ "error": { "code": code, "message": message, "requestId": "req_err" } }),
    )
}

const ORG: &str = "org_0000000000000000000000000000000a";
const AGENT: &str = "prj_0000000000000000000000000000000b";

fn route(state: &State, r: &Req) -> (u16, Value) {
    state
        .seen
        .lock()
        .unwrap()
        .push(format!("{} {}", r.method, r.path));
    let signed_in = r.auth.as_deref() == Some(TOKEN);
    match (r.method.as_str(), r.path.as_str()) {
        ("POST", "/v1/auth/cli/device/start") => {
            assert!(r.body["clientName"].as_str().unwrap().starts_with("desky "));
            ok(
                json!({ "deviceCode": DEVICE, "userCode": "BCDF-GHJK", "verificationUri": null, "verificationUriComplete": null, "expiresIn": 600, "interval": 1 }),
            )
        }
        ("POST", "/v1/auth/cli/device/poll") => {
            assert_eq!(r.body["deviceCode"], DEVICE);
            if state.polls.fetch_add(1, Ordering::SeqCst) == 0 {
                ok(json!({ "status": "pending", "interval": 1 }))
            } else {
                ok(
                    json!({ "status": "complete", "token": TOKEN, "tokenType": "bearer", "expiresAt": "2027-01-19T00:00:00.000Z",
                    "user": { "id": "usr_1", "email": "rahul@example.com", "displayName": "Rahul" } }),
                )
            }
        }
        _ if !signed_in => err(
            401,
            "unauthenticated",
            "Missing or invalid Authorization header",
        ),
        ("GET", "/v1/auth/session") => ok(
            json!({ "session": { "id": "ses_1", "expiresAt": "2027-01-19T00:00:00.000Z" }, "user": { "id": "usr_1", "email": "rahul@example.com" } }),
        ),
        ("POST", "/v1/auth/logout") => ok(json!({ "success": true })),
        ("GET", "/v1/organizations") => ok(
            json!({ "organizations": [{ "id": ORG, "slug": "sourceplane", "name": "Sourceplane" }] }),
        ),
        ("GET", p) if p == format!("/v1/organizations/{ORG}/agents") => ok(
            json!([{ "id": AGENT, "name": "Program Ops", "status": "live", "publishedVersion": 3, "hasUnpublishedChanges": false, "toolsGranted": 4, "runsThisWeek": 12 }]),
        ),
        ("POST", p) if p == format!("/v1/organizations/{ORG}/projects/{AGENT}/bot/publish") => {
            ok(json!({ "version": 4, "status": "published" }))
        }
        ("PUT", p)
            if p == format!(
                "/v1/organizations/{ORG}/projects/{AGENT}/datastore/drafts/items/a%2Fb"
            ) =>
        {
            assert_eq!(r.body, json!({ "value": { "n": 1 } }));
            ok(json!({ "key": "a/b", "version": 2 }))
        }
        ("GET", p) if p == format!("/v1/organizations/{ORG}/mcp/relays/rly_1/events") => {
            assert!(r.query.contains("hold=25"));
            if state.relay_calls.fetch_add(1, Ordering::SeqCst) == 0 {
                ok(json!({ "relay": "rly_1", "status": "open", "events": [], "cursor": "7" }))
            } else {
                assert!(r.query.contains("cursor=7"));
                ok(
                    json!({ "relay": "rly_1", "status": "open", "events": [{ "kind": "answer", "answer": "ship it" }], "cursor": "8" }),
                )
            }
        }
        _ => err(404, "not_found", &format!("Route not found: {}", r.path)),
    }
}

fn serve() -> (String, Arc<State>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let state = Arc::new(State::default());
    let s = state.clone();
    thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { continue };
            if let Some(req) = read_req(&mut stream) {
                let (status, body) = route(&s, &req);
                respond(&mut stream, status, body);
            }
        }
    });
    (url, state)
}

fn desky(url: &str, dir: &std::path::Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_desky"))
        .args(args)
        .env("NO_PROXY", "127.0.0.1")
        .env("DESKY_API_URL", url)
        .env("DESKY_CONFIG_DIR", dir)
        .env_remove("DESKY_TOKEN")
        .env_remove("DESKY_ORG")
        .output()
        .unwrap()
}

fn stdout(o: &Output) -> String {
    String::from_utf8_lossy(&o.stdout).to_string()
}

#[test]
fn signs_in_with_the_device_flow_and_manages_desky() {
    let (url, state) = serve();
    let dir = tempfile::tempdir().unwrap();
    let cfg = dir.path();

    // Before sign-in: exit 3.
    let o = desky(&url, cfg, &["agent", "list"]);
    assert_eq!(
        o.status.code(),
        Some(3),
        "{}",
        String::from_utf8_lossy(&o.stderr)
    );

    let o = desky(&url, cfg, &["login", "--no-browser"]);
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    let err = String::from_utf8_lossy(&o.stderr);
    assert!(err.contains("BCDF-GHJK"), "{err}");
    assert!(stdout(&o).contains("Signed in"), "{}", stdout(&o));
    // One organization: chosen for you.
    assert!(
        stdout(&o).contains("Organization: sourceplane"),
        "{}",
        stdout(&o)
    );
    assert_eq!(state.polls.load(Ordering::SeqCst), 2);

    let creds: Value =
        serde_json::from_str(&std::fs::read_to_string(cfg.join("credentials.json")).unwrap())
            .unwrap();
    assert_eq!(creds["token"], TOKEN);

    let o = desky(&url, cfg, &["whoami"]);
    assert!(stdout(&o).contains("rahul@example.com"), "{}", stdout(&o));

    let o = desky(&url, cfg, &["agent", "list"]);
    assert!(o.status.success());
    assert!(stdout(&o).contains("Program Ops"));

    let o = desky(&url, cfg, &["--json", "agent", "list"]);
    let v: Value = serde_json::from_str(&stdout(&o)).unwrap();
    assert_eq!(v[0]["id"], AGENT);

    // An agent by name.
    let o = desky(&url, cfg, &["agent", "publish", "program ops"]);
    assert!(
        stdout(&o).contains("version 4"),
        "{}",
        String::from_utf8_lossy(&o.stderr)
    );

    let o = desky(
        &url,
        cfg,
        &["store", "put", AGENT, "drafts", "a/b", r#"{"n":1}"#],
    );
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));

    let o = desky(&url, cfg, &["api", "GET", "/v1/organizations/{org}/agents"]);
    assert!(stdout(&o).contains("Program Ops"));

    let o = desky(&url, cfg, &["api", "GET", "/v1/nope"]);
    assert_eq!(o.status.code(), Some(4));
    assert!(String::from_utf8_lossy(&o.stderr).contains("not_found"));

    // A relay wait holds through an empty answer and exits on the first event.
    let o = desky(&url, cfg, &["relay", "wait", "rly_1"]);
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    let v: Value = serde_json::from_str(&stdout(&o)).unwrap();
    assert_eq!(v["events"][0]["answer"], "ship it");
    assert_eq!(v["cursor"], "8");

    let o = desky(&url, cfg, &["logout"]);
    assert!(o.status.success());
    assert!(!cfg.join("credentials.json").exists());
    assert!(state
        .seen
        .lock()
        .unwrap()
        .iter()
        .any(|s| s == "POST /v1/auth/logout"));
}

#[test]
fn takes_a_token_from_stdin_and_the_environment() {
    let (url, _state) = serve();
    let dir = tempfile::tempdir().unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_desky"))
        .args(["login", "--with-token"])
        .env("NO_PROXY", "127.0.0.1")
        .env("DESKY_API_URL", &url)
        .env("DESKY_CONFIG_DIR", dir.path())
        .env_remove("DESKY_TOKEN")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(TOKEN.as_bytes())
        .unwrap();
    let o = child.wait_with_output().unwrap();
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));

    let other = tempfile::tempdir().unwrap();
    let o = Command::new(env!("CARGO_BIN_EXE_desky"))
        .args(["--json", "org", "list"])
        .env("NO_PROXY", "127.0.0.1")
        .env("DESKY_API_URL", &url)
        .env("DESKY_CONFIG_DIR", other.path())
        .env("DESKY_TOKEN", TOKEN)
        .output()
        .unwrap();
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    assert!(stdout(&o).contains("sourceplane"));

    let o = Command::new(env!("CARGO_BIN_EXE_desky"))
        .args(["org", "list"])
        .env("NO_PROXY", "127.0.0.1")
        .env("DESKY_API_URL", &url)
        .env("DESKY_CONFIG_DIR", other.path())
        .env("DESKY_TOKEN", "sps_ses_wrong.token")
        .output()
        .unwrap();
    assert_eq!(o.status.code(), Some(3));
}
