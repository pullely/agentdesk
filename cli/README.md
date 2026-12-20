# desky — the Desky CLI

`desky` manages Desky from a terminal or a script, over the same API as the
console. It is written in Rust and ships as one static binary for macOS,
Linux and Windows. User guide: [desky.work/cli](https://desky.work/cli/).

```sh
curl -fsSL https://desky.work/install.sh | sh     # macOS, Linux
irm https://desky.work/install.ps1 | iex           # Windows (PowerShell)

desky login            # your browser approves the sign-in
desky org use <org>
desky agent list
```

## Sign-in

`desky login` uses a device grant (RFC 8628), the way the orun CLI signs in to
Orunbase:

1. `POST /v1/auth/cli/device/start` returns a device code (kept secret by the
   CLI) and a user code `XXXX-XXXX`.
2. The CLI opens `https://app.desky.work/cli?code=XXXX-XXXX`. The person,
   signed in to the console, checks the code and presses Approve
   (`POST /v1/auth/cli/device/{code}/approve`).
3. The CLI polls `POST /v1/auth/cli/device/poll` every 5 seconds and receives a
   new 30-day session token once, which it stores in
   `~/.config/desky/credentials.json` (mode 0600).

`desky logout` revokes that session (`POST /v1/auth/logout`). `DESKY_TOKEN` (a
session token or an API key) overrides the stored sign-in, for CI.

The server side lives in `apps/identity-worker` (`services/cli-device.ts`,
migration `480_identity_cli_device_grants`), `apps/api-edge`
(`auth-facade.ts`) and the console page `apps/web-console-next/src/app/(app)/cli`.

## Layout

| File | What |
|---|---|
| `src/main.rs` | The command line (clap) and exit codes |
| `src/api.rs` | HTTP client; unwraps `{ data, meta }`, reads `{ error }` |
| `src/config.rs` | `config.json` (API URL, organization) and `credentials.json` |
| `src/ctx.rs` | Resolves the API URL, token, organization and agents by name |
| `src/commands/*` | One module per command group; `raw.rs` is `desky api` |
| `tests/cli.rs` | The real binary against a fake API: device sign-in, commands, relay wait, logout |

## Develop

```sh
cd cli
cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test
cargo run -- --api-url https://api-stage.desky.work login
```

## Release

`.github/workflows/desky-cli.yml` checks and builds every pull request that
touches `cli/`. On main, when `version` in `Cargo.toml` has no
`desky-cli-v<version>` release yet, it builds `desky-<target>.tar.gz` (and the
Windows `.zip`) for x86_64 and arm64 Linux (musl), macOS and Windows,
publishes them with `SHA256SUMS` as the latest release, and the installers on
desky.work pick them up. Bump the version to release.
