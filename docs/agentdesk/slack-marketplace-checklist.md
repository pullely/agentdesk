# agentdesk — Slack Marketplace submission checklist (shared app)

What the shared **agentdesk** app needs before it is submitted to the Slack
Marketplace, and where each item stands.
- ✅ done.
- 🟡 exists, needs a person's review.
- ⬜ to do.

This list was written from what agentdesk ships. Before submitting, check it against Slack's current Marketplace guidelines and review checklist: they change.

## The app

- ⬜ **The production app exists**, created from the prod manifest (`GET https://agentdesk-slack-gateway-worker-prod.openproduct.workers.dev/slack/manifest.json`). This is a person's step (`WAITING.md`).
- 🟡 **App name, short and long description, icon (512×512) and a background colour.**
  - The manifest carries the name and short description.
  - The icon and long description need design.
- ✅ **Distribution:** OAuth v2 with a signed, expiring `state`. The redirect URL is in the manifest, and installs land per org (`slack_installations`).
- ✅ **No user tokens.** It is a bot-token-only app. Per-person access to *connectors* uses those providers' OAuth, never Slack user tokens.

## Scopes, and why each one is needed

Slack reviewers ask for this table.

| Scope | Used for |
|---|---|
| `app_mentions:read` | answering an @mention in a channel the agent is bound to |
| `channels:history`, `groups:history` | the "every message" trigger in a bound channel, and reading a thread the agent was asked in (cold start) |
| `im:history`, `im:read`, `im:write` | DMs with an agent |
| `chat:write` | answering, and the approval buttons |
| `chat:write.customize` | each agent posts under its own name and icon through the one shared app |
| `commands` | `/agent <name> <question>` |
| `users:read` | ⬜ **requested but not used yet.** Agents address people as `<@U…>`, and nothing calls `users.info`. Drop it from the manifest before submitting, unless a feature needs it by then. |

- ✅ **Minimal by design:** no `channels:read` for history browsing, no `files:*`, and no admin scopes. An agent's own app requests fewer scopes still (no `commands`).

## Security and data

- ✅ **Every request is verified before it is parsed:** HMAC-SHA256 with the app's signing secret, a 5-minute timestamp window, and retries acked without a second answer.
- ✅ **Tokens are encrypted at rest** (AES-256-GCM under a per-org key wrapped by a KEK). Bot tokens are deleted on `app_uninstalled` / `tokens_revoked`.
- ✅ **Tenant isolation:** an installation belongs to one org. Durable Object names are tenant-prefixed. Approval buttons and agent-app callbacks only reach their own org and team.
- ✅ **Message text:** it is not stored by the gateway. Threads the agent answers are kept in that thread's Durable Object memory and expire after 30 idle days. The MCP inbox index holds metadata only and is kept 30 days.
- ✅ **Prompt-injection defences** are tested in CI (`tests/agent-runtime-worker/src/injection.test.ts`): a policy gate on every tool call, untrusted-content marking, and credential redaction in traces.
- 🟡 **The data-retention statement and the sub-processors list** (Cloudflare; model providers when a customer brings a key) need to go into the privacy policy.

## Policies and pages

- 🟡 **Privacy policy:** https://orunbase.com/privacy/ (Sourceplane Technologies Private Limited). It needs an agentdesk section covering Slack data, retention and deletion.
- 🟡 **Terms of service:** https://orunbase.com/terms/.
- ⬜ **Support page and support email** listed in the app.
- ⬜ **A landing page** for agentdesk, with install instructions and screenshots.

## Review

- ⬜ **A test workspace** for Slack's reviewers, with an agent bound to a channel and a short script:
  1. mention it;
  2. DM it;
  3. run `/agent`;
  4. trigger an Ask first and approve it.
- ⬜ **Screenshots:** an answer in a thread, the approval buttons, and the agent builder.
- ⬜ **Uninstall behaviour demonstrated:** the token is wiped and nothing is answered afterwards.
- ⬜ **Submit,** and track it in `WAITING.md`.
