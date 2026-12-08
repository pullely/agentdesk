# agentdesk-agent-bots (AD) — Implementation status

As-built ≠ intent. This file records what actually shipped, and every place
the code departed from `design.md`.

| Milestone | State | PR |
|---|---|---|
| AD0 — the spec | ✅ Shipped 2026-11-22 | pullely/agentdesk#3 |
| AD1 — MVP | ✅ Landed on stage and prod 2026-12-01; end-to-end Slack and playground verification waits on two human steps (`WAITING.md`) | #5 (AD-2), #6 (AD-3), #7 (AD-11), #8 (AD-4), #9 (AD-12), #10 (AD-5), #11 (AD-6), #12 (AD-7), #13 (BASE-4); re-plan #14 (AD-13), #15 (AD-15), #16 (AD-14), #17 (AD-16) |
| AD2 — approvals and catalog connectors | ✅ Landed on stage and prod 2026-12-01; a live Slack approval and a live OAuth provider wait on the same human steps | #18 (AD-8), #19 (AD-9) |
| AD3 — custom apps, publishing, plans | ✅ Landed on stage and prod 2026-12-01; a real own-app creation needs a person's Slack configuration token | #21 (AD-17), #20 (AD-18), #22 (AD-19) |
| AD5 — agents over MCP | ✅ Landed on stage and prod 2026-12-01; a real Claude Code sign-in needs a signed-in agentdesk user | #23 (AD-20), #24 (AD-21), AD-22 (this PR) |
| AD4 — hardening | ✅ Landed 2026-12-01 | #27 (AD-23), #26 (AD-24), AD-25 (this PR) |
| AD6 — building agents over MCP | ✅ Landed on stage and prod 2026-12-05; on stage Claude created "CRM assistant" over MCP and a person published it in the console | #47 (AD-37), #48 (AD-38), #49 (AD-39), AD-45 (this PR: rate limit) |
| AD7 — interactive messages | ✅ Landed on stage and prod 2026-12-05; a live click in Slack waits on a person | #52 (AD-41), #53 (AD-42), #54 (AD-43), #55 (AD-44) |

## AD1 — what is live

| Component | stage / prod | Verified |
|---|---|---|
| migration `200_agents_foundation` | applied by db-migrate on both | db-migrate jobs green in the AD-2 convergence; tests on SQLite |
| config-worker model keys + vault | deployed | `/v1/organizations/{org}/model-keys` reaches config-worker (401 without a session); 206 tests |
| bots-worker | `agentdesk-bots-worker-{stage,prod}` | `…/projects/{p}/bot` through api-edge answers 401 without a session; 10 tests |
| agent-runtime-worker (`ThreadAgent`) | `agentdesk-agent-runtime-worker-{stage,prod}` | converged; 11 tests incl. the ThreadAgent FIFO, pinning, streaming |
| slack-gateway-worker | `https://agentdesk-slack-gateway-worker-{stage,prod}.openproduct.workers.dev` | `/health` 200 on both; a forged event is refused; 13 tests |
| connectors-worker (`McpSession`) | `agentdesk-connectors-worker-{stage,prod}` | converged with #11; 6 tests |
| console Agents area + bot builder | `https://agentdesk-web-console-next-{stage,prod}.openproduct.workers.dev` | `next build` green; nav tests updated |

**Not yet verified live:** a real Slack thread answered by a published bot,
and a playground run through the console. Both need a signed-in user, and
the Slack one needs the shared Slack app (or a registered one). Sign-in to
agentdesk itself is not possible yet: the baseline sends magic links from an
unverified example domain and no OAuth provider is configured. Both steps are
in `WAITING.md`.

## AD1 re-plan (AD-13) — what changed in the product

Agents replace projects and environments (design §1): an agent is backed by
a hidden project (#16), a channel runs an agent's draft or its published
version (`slack_bindings.runs`, migration `210`), and the console is
agent-first (#17): Agents home, New agent from a template, the builder with
a live test chat and a publish diff, Runs across agents, Connections.
Verified live on both environments: `/orgs/{org}/agents`, `/agents/new`,
`/runs`, `/connections` answer 200; `GET /v1/organizations/{org}/runs`
answers 401 without a session.

## AD2 — what is live

| Piece | Where | Verified |
|---|---|---|
| Approvals in Slack (AD-8, #18) | agent-core `pauseOnApproval`; `ThreadAgent` parks the run (`suspended`), posts Approve / Deny, holds the thread, resumes on the requester's click, expires after 15 minutes; `/internal/approval`; gateway `/slack/interactivity` | deployed on both; agent-core 30, runtime 14, gateway 16 tests (approve runs once, deny never, other users refused, cross-org/team buttons 403, forged 401). Live `/slack/interactivity` answers 503 `slack_not_configured` until the shared Slack app's signing secret exists — it fails closed |
| OAuth 2.1 connectors (AD-9) | connectors-worker `oauth.ts` (RFC 9728 → 8414/OIDC discovery, RFC 7591 registration, PKCE S256, RFC 8707 resource), `tokens.ts` (vault-sealed token sets, refresh a minute early); migration `220_connectors_oauth`; `POST …/connectors/{id}/authorize`; public `GET /v1/connectors/oauth/callback` through api-edge | connectors 12 tests against a fake authorization server and MCP server that enforce PKCE and the resource; api-edge 3 |
| Per-Slack-user tokens (AD-9) | `user-oauth` connectors: one `McpSession` per org:server:user; a person without a token gets a private connect link (ephemeral, one-use, 10 minutes) and the model is told only to ask them to connect | runtime test: the link goes only to the requester, never into the thread |
| Console | Connections → Connectors: sign-in choice (none, bearer, OAuth for the org, OAuth per person), Authorize / Re-authorize | `next build`, 272 console tests |

**AD2 departures.**

- Only the requester can decide an approval. The design also allows "a role
  named in policy"; that waits for AD5's policy surface and is not built.
- One approval is pending per thread at a time; later turns in the thread
  queue behind it. Several ask-first calls in one model step are shown and
  decided together.
- No hand-picked "catalog": any MCP server that publishes OAuth metadata and
  allows dynamic client registration can be added. Servers that need a
  pre-registered client are refused with a clear error (`oauth_unsupported`).
- A `user-oauth` connector also keeps the admin's own authorization, used
  only to list and sync its tools — never to act for someone in Slack.

## AD3 — what is live

| Piece | Where | Verified |
|---|---|---|
| An agent's own Slack app (AD-17, #21) | slack-gateway `agent-app.ts`: generated manifest (request URLs under `/slack/apps/{agent}/…`, no `commands` scope), `apps.manifest.create` with a configuration token used once, Slack's prefilled `?new_app=1&manifest_json=` link + register fallback, the app's own OAuth install (`oauth.v2.access`, Basic auth, signed state naming org/agent/app); migration `230_slack_agent_apps`; console Channels → "Its own Slack app" (3 steps) | gateway 19 tests at merge (events verify only with the app's own secret and reach its agent; config token and secrets never stored in the clear; a state on another agent's path refused; removal stops routing). Live: `…/agents/{agent}/slack/app` 401 without a session |
| Roll back (AD-18, #20) | `POST …/bot/rollback {version}` re-publishes an earlier version's frozen row; draft untouched; audited; console Versions tab | bots-worker 18 tests; live 401 without a session on both |
| Plans (AD-19) | billing-worker catalog: `limit.agent_runs_monthly` (free 300 · pro 5,000 · business 50,000 · enterprise unlimited) and `limit.ai_tokens_monthly` (Workers AI tokens: 1M · 20M · 200M · unlimited), free defaults for existing orgs; slack-gateway checks usage this UTC month before every turn (limits cached 60 s) and tells each person once a month (`240_agents_quota_notices`); the slash command answers with the note | gateway 23, billing 160 tests (under the limit runs; over it no run and one note per person; BYOK tokens not counted; billing down → agents keep answering) |

**AD3 departures.**

- The own-app upgrade is not behind a paid tier yet: any admin with
  `provider_key.manage` can use it. Gating it on a plan is one entitlement
  check when pricing is decided.
- Plans are enforced at the Slack gateway only. Playground runs count
  toward the month but are not refused, so a builder can always test.
- Polar products for the plans are not created here: the catalog is the
  source of truth for limits, and wiring prices to Polar products needs the
  account's Polar access (a person's decision on pricing).
- Rollback re-publishes the earlier version's own row instead of minting a
  new version number; the Versions tab shows which one is live.
- A real `apps.manifest.create` call is unverified live (it needs a
  person's configuration token); its request and response follow Slack's
  docs as read on 2026-12-01, and the App Manifest API is marked beta.

## AD5 — what is live

| Piece | Where | Verified |
|---|---|---|
| agent-mcp-worker (AD-20, #23) | `https://agentdesk-agent-mcp-worker-{stage,prod}.openproduct.workers.dev/mcp` (Streamable HTTP, MCP 2025-06-18); agent API keys (`adk_`, hash only); `agent_list`, `inbox_list`, `thread_read`, `channel_list`, `message_post`, `reaction_add`, `approval_status`; per-agent capabilities; the person's access re-checked per call; ask-first approvals on the MCP tab; every call a run; migration `250_agent_mcp`; `agent.mcp.manage`; console MCP tab | deployed on both; `/mcp` without a key 401, `/health` 200; 7 tests at merge |
| OAuth 2.1 (AD-21, #24) | RFC 9728/8414 metadata, RFC 7591 registration (public clients, https or loopback), code + PKCE S256 → one-use codes, 1 h access / rotating 30-day refresh tokens (hashed, migration `260`); console consent `/mcp/authorize` with agent picking (view-only greyed, all-agents opt-in) | 5 tests (one-use codes, rotation, revoke → 401) |
| The agent itself (AD-22) | runtime `/internal/mcp/{tools,ask,tool}`: `agent_ask` runs the published version; the agent's granted tools re-exposed under their own names and run through its OPA policy; a tool granted ask-first waits for the person, and approval never widens a deny | runtime 19, agent-mcp 15 tests |

**AD5 departures.**

- **Ask first is decided on the agent's MCP tab, not in a Slack DM.** A
  console person has no known Slack identity to DM; the tab's "Waiting for
  you" list is the person who connected the client, and only they can
  decide. A Slack DM can follow once people link their Slack user.
- **The "via" line is fixed** (`_via <client> (MCP)_`), not configurable,
  and does not name the person.
- **An org admin cannot yet disable "all agents I can access"** for the
  org; it is off by default on the consent screen.
- **The plan's run quota does not apply to MCP calls yet.** It is enforced at the Slack gateway only. Posts over MCP are bounded by ask-first and, since AD-23, by 10 posts a minute per client.
- **MCP runs are `source = api`** with `model = mcp:<client>` and
  `mcp_client_id`: widening the `source` CHECK would rebuild `agent_runs`.
- **The consent page loses its place on sign-in**: a person who is not
  signed in signs in, then starts again from the client.

## AD4 — hardening

| Piece | Where | Verified |
|---|---|---|
| Prompt-injection suite (AD-23) | `tests/agent-runtime-worker/src/injection.test.ts`. 27 cases drive the real loop, policy and sandbox with a model scripted to misbehave: 19 shell escapes, ungranted and denied tools, argument constraints, ask-first with no person, instructions in tool output, an early `</untrusted>`, credentials in output. | Runs in CI; every case is refused. It found that a call to a never-given tool was traced as `allow`; agent-core now traces `deny`. |
| MCP post limits (AD-23) | 10 posts a minute per MCP client as the agent, ask-first requests included | agent-mcp test |
| Load test (AD-24) | [load-test.md](load-test.md). Gateway: 5,000 signed events all acked and handed off once. ThreadAgent: 200 threads × 10 turns all answered once and in order. | Small sizes run in CI |
| Docs (AD-25) | `docs/agentdesk/user-guide.md`, `operator-guide.md`, `slack-marketplace-checklist.md`; starter agents rewritten, plus **Release notes** | bots-worker template test |

## Stage end to end (2026-12-05)

The first live run through Slack on stage, and what it took.

- **Slack apps exist.**
  - Stage "agentdesk (stage)" (A0CPSMW9ZQR) and prod "agentdesk" (A0CP9FS7RT9) were created from the gateway's `/slack/manifest.json` in the Sourceplane workspace.
  - Each environment's `SLACK_APP_ID`, `SLACK_CLIENT_ID`, `SLACK_SIGNING_SECRET` and `SLACK_CLIENT_SECRET` are in Orunbase.
  - Both gateways report `"slack":"configured"`, and Slack verified both events URLs.
- **Stage is installed** in Sourceplane through the console's Add to Slack. An agent on glm-5.3 is published and bound to #test.
- **Verified in Slack:** an @mention in #test was answered in its thread with the reply streamed and one footer, and the run is listed on the console's Runs page.
- **Verified in the playground:** every listed model answers (glm-5.3, deepseek-v4.1-flash, gemma-4, qwen3.8, llama-4-scout, gpt-oss-120b), and multi-turn chats keep one footer.
- **Not yet tested:**
  - follow-ups in a thread, DMs, `/agent`, approvals and tool grants in Slack;
  - the prod install, which needs the owner's sign-in on the prod console.

Testing found five faults no suite had caught, because every suite fakes Workers AI:

- **AD-27 (#30):** a failed model call recorded only the AI SDK's "No output generated". The run now keeps the provider's error.
- **AD-28 (#31):** the AI Gateways named in `AI_GATEWAY_ID` (`agentdesk-stage` / `agentdesk-prod`) do not exist, so every run failed with 2001. The runtime now falls back to Workers AI directly. Creating the gateways turns logging back on.
- **AD-29 (#32):** workers-ai-provider 4.0.1 emits text twice for chunks that carry both `response` and `choices[].delta.content`. agent-core now wraps the binding.
- **AD-30 (#33):** Cloudflare removed kimi-k2.6 (the default) and qwen3-30b on 2026-11-20 (5028).
  - The default is now glm-5.3.
  - Saved bots on a removed model run on its replacement.
- **AD-31 (#34):** reply footers went back to the model in the history, and replies came out with two. They are now stripped from assistant turns.

Console issues found then, since fixed:
- Save draft looked stuck for ~4 s (profile, then draft, then a refetch) — AD-33 (#36) writes both at once and puts the draft in the cache.
- The "Draft saved" toast covered the playground's Send button — AD-33 moved toasts to top-centre.

Fixes from the rest of 2026-12-05's stage testing:
- **AD-34 (#37):** a draft save made ~6 sequential D1 round trips; now one `UPDATE … RETURNING` beside the profile upsert, audit in `waitUntil` (~0.7 s, was ~1.9 s).
- **AD-35 (#38):** the connector OAuth callback ended on a 401: the edge's service-binding fetch followed connectors-worker's 302 to the console, and a service binding sends every request to the bound worker. It is forwarded with `redirect: "manual"`.
- **AD-36 (#44):** tools granted after publishing never reached the playground (it ran the published version's frozen grants) and opened no draft, so they could never be published. The playground runs the live grants; a grant change opens a draft.
- **AD-40 (#51):** a workspace could hold only one `/agent` command across all agents (the route index covered commands, whose channel is ''); commands are now unique by name.

## AD6 — what is live

Design §7b. An MCP connection may build agents for the person who connected it when that person ticks *Also let it create and edit agents* on the consent screen (`agent_mcp_clients.builder`; never on agent API keys).

- Eight `builder_*` tools call bots-worker and slack-gateway-worker over service bindings **as that person** (`x-agentdesk-via: mcp:<client>`), so policy, validation, plan limits and audit are the console's.
- Drafts only. `builder_tools_set` and `builder_channels_set` always create an approval holding the exact change (`+ search (brokecrm): allow`); channels always run the published version. No MCP tool publishes, rolls back, deletes or handles a secret.
- A draft edited over MCP shows *Draft edited by Claude over MCP* until a console edit (`bots_config_versions.edited_via`).
- AD-45: builder calls that change or run something are limited to 20 per connection per minute (`agent_mcp_builder_calls`); reads are not counted.
- Verified on stage: a reconnect without removing the old connection reused it (no consent screen); after removing it, the new connection had the permission, and Claude created *CRM assistant*, edited its draft, ran the playground and requested tools, which waited for approval.

## AD7 — what is live

Design §7c. A **prompt** is a question with 2–5 buttons posted as an agent (`agent_prompts`, migration 290).

- **AD-42 (#53)** slack-gateway-worker: a click (`agentdesk_prompt_*`) on the shared app or an agent's own app is acked at once; the prompt must be the installation's org and workspace; it is answered once (`open → answered` in one statement, unexpired) by someone allowed; otherwise the clicker is told why, privately (`response_url`). The message becomes *<@user> chose X*. The answer goes to whoever asked.
- **AD-43 (#54)** `askChoice` built-in: posts the question in the thread and the turn stops (`hasToolCall`); the click is the thread's next turn, `[button] <@U…> chose "…" (value: …)`. Off Slack it returns the question as text.
- **AD-44 (#55)** MCP: `message_post` with `buttons` returns `mpr_…`; `prompt_status` (waits up to 25 s), `prompt_cancel`, `inbox_list kind:action`. A connection sees only its own questions.

Departures: the click for an MCP prompt is read from `agent_prompts` (`inbox_list kind:action` queries it) rather than an `agent_inbox` row, which would have needed rebuilding that table for its CHECK; the built-in is named `askChoice` like the others, not `ask_choice`.

## AD-48 — agent avatars

Every agent has an avatar. With none set it is generated: a bot (antenna,
head, two eyes, mouth, shoulders) in white on a colour picked from its
project id — the console's existing agent palette, now ten colours, each
4.5:1 against white. The figure and the colour function live once in
`@saas/contracts/avatar`; bots-worker rasterizes it to a 128×128 PNG
(signed-distance anti-aliasing, zlib from `CompressionStream("deflate")`,
no dependency), the console draws the same shapes as SVG.

- **Public route.** `GET|HEAD /v1/avatars/prj_….png` on api-edge, no session,
  forwarded to bots-worker: the upload with its own content type, else the
  generated PNG; 404 for an id that is no active agent; nothing else is
  public. `?v=` of the current image (`g1` for generated, the upload's
  sha256 prefix) is cached a week, `immutable`; any other `?v=` five minutes.
- **Upload.** `PUT …/projects/{p}/bot/avatar` (`bot.config.write`, like the
  profile update): PNG, JPEG, WebP or GIF, at most 256 KB, checked by magic
  bytes against the declared type. Stored in `agent_avatars` (migration
  380); the profile's `avatarUrl` becomes the public URL with `?v=`.
  `DELETE` the same path resets to the generated one. Audited as
  `bot.avatar.uploaded` / `bot.avatar.reset`. A profile update that points
  the avatar anywhere else drops the stored upload.
- **Posting.** agent-runtime (`botIdentity`) and agent-mcp (`voiceFor`) post
  on the shared app with the agent's avatar, else the generated PNG URL on
  `PUBLIC_API_ORIGIN` (a new var, stage and prod, on bots, agent-runtime and
  agent-mcp Workers).
- **Console.** Configure → Details (desktop and phone) shows the avatar with
  *Upload image* (type, size and magic-byte check before sending, a preview
  while it uploads), *Reset to generated*, and *or paste an https URL*. An
  upload or reset saves at once; a pasted URL saves with the draft. The
  agents list, the builder header and the "In Slack" summary show the
  avatar in place of the initials tile.

Departures: the bytes are base64 in a TEXT column (`bytes_b64`), not a BLOB —
the shared SQL executor binds objects as JSON and D1 returns BLOBs in more
than one shape; 256 KB stays well under D1's 2 MB row limit. An agent's own
Slack app (AD-17) posts with that app's icon, which Slack does not let an
API set, so slack-gateway's own-app paths are unchanged. `agent_list` over
MCP does not expose the avatar (it reads no profile today; not worth a read
per agent).

## AD-49 — the domain is desky.work

- The zone `desky.work` is in the openproduct Cloudflare account (added
  2026-12-08 with no DNS imported; registrar Namecheap points at Cloudflare's
  nameservers). Email Routing forwards every `@desky.work` address to the
  owner's inbox.
- `agentdesk.example.com` is replaced everywhere: console `stage.desky.work` /
  `app.desky.work` (prod is `app.`, not `prod.`, as in orun-cloud), API
  `api-stage.desky.work` / `api.desky.work`, mail from
  `no-reply@mail.desky.work` named "Desky".
- `infra/terraform/cloudflare-domain` is live: the baseline's 0085a
  `removed {}` fence is dropped (the parked component never wrote state) and
  `cloudflare_workers_domain` attaches the console and, new here, the API
  (`API_CUSTOM_DOMAIN`, as orun-cloud does). workers.dev hostnames keep
  serving, so Slack event URLs, OAuth callbacks and `PUBLIC_API_ORIGIN` are
  unchanged; moving them to `api.desky.work` is a later step.
## AD-50 — the product is called Desky

The name people read is now **Desky**: console copy and its default product
name (page title "Desky Console", manifest), Slack copy (the generated shared
and per-agent app manifests, the management channel's welcome, the link,
quota and failure notices, the install pages), the MCP server's
`serverInfo.name`, its instructions and tool descriptions, the connectors'
OAuth `client_name` and MCP `clientInfo`, the platform preamble ("running
inside Desky"), the CLI's `PRODUCT_NAME`, READMEs, component descriptions
and the user, operator and jobs guides. `.rebrand/values.json` `productname`
is `Desky`.

Unchanged on purpose: every identifier — Worker, D1, KV and AI Gateway
names, `@saas/*` packages, the SDK class `Agentdesk` and `AgentdeskError`,
the `agentdesk` CLI binary, keychain service and config dir, env vars,
`x-agentdesk-*` headers, the `agentdesk-jobs/1` and `Agentdesk-Webhooks/1.0`
user agents, Slack `action_id`s and `block_id`s, storage prefixes, the
`agentdesk-admins` channel name, migrations, and the epic directories.
Deployed copy follows the wrangler vars: the console's `CONSOLE_PRODUCT_NAME`
is `Desky` here, and notifications' `EMAIL_FROM_NAME` became `Desky` in AD-49.
The console's smoke check accepts either "agentdesk Console" or "Desky
Console" so a half-deployed fleet still passes. The live Slack apps'
names ("agentdesk", "agentdesk (stage)") are set at api.slack.com, not here.

## AD-51 — Desky answers on its own hostnames

| | stage | prod |
|---|---|---|
| console | `stage.desky.work` | `app.desky.work` |
| API | `api-stage.desky.work` | `api.desky.work` |
| MCP | `mcp-stage.desky.work/mcp` | `mcp.desky.work/mcp` |
| Slack gateway | `slack-stage.desky.work` | `slack.desky.work` |

`cloudflare-domain` attaches agent-mcp and slack-gateway too
(`MCP_CUSTOM_DOMAIN`, `SLACK_CUSTOM_DOMAIN`). `PUBLIC_API_ORIGIN`,
`CONSOLE_URL`, the Workers' `PUBLIC_HOST`, the sign-in `OAUTH_REDIRECT_BASE_URL`,
the CLI default and the SDK docs point there; workers.dev keeps serving beside
them, so per-agent Slack apps and existing MCP connections keep working.
Departure: the connectors' `OAUTH_REDIRECT_BASE_URL` stays on workers.dev —
connector OAuth clients are registered once with that redirect, and a new one
would fail re-authorization until each connector re-registers. The SSRF guard
treats `desky.work` and its subdomains as Desky's own.

## AD-52 — the landing page

- `apps/landing` is a new `cloudflare-workers-assets-turbo` component: one
  static page in plain HTML and CSS (no framework, no script, no web fonts
  or third-party assets), deployed as `agentdesk-landing-stage` and
  `agentdesk-landing-prod` on workers.dev. Sections: hero ("Open the
  console" → `https://app.desky.work`, "Connect over MCP" →
  `https://mcp.desky.work/mcp`), six feature cards (Slack, MCP connectors,
  approvals, datastore, jobs, relay), three steps, footer.
- The Desky mark is new: a speech bubble standing on desk legs
  (`public/favicon.svg`). `brand/render.sh` rasterises it with headless
  Chrome and `sips` into `favicon.ico`, `favicon-32.png`,
  `apple-touch-icon.png`, `icon-512.png` and the 1200×630 `og-image.png`.
- The build is a check (`scripts/check.mjs`): meta and Open Graph tags,
  local links and anchors, alt text, icon sizes, and 4.5:1 contrast for
  every colour pair, light and dark. `_headers` sets a same-origin-only CSP
  and cache lifetimes; unknown paths get `404.html`.
- The Worker has no bindings, so its `wrangler.jsonc` is committed (as the
  console's is) and it needs no fleet-stubs placeholder or `.gitignore` line.
- Not here: the custom domain `desky.work` → `agentdesk-landing-prod` is
  attached separately in `infra/terraform/cloudflare-domain`. The console
  has no single favicon file to replace, so it keeps its icons.

## AD-53 — desky.work serves the landing page

`cloudflare-domain` attaches the landing Worker per environment from
`LANDING_CUSTOM_DOMAINS` (comma list, one `cloudflare_workers_domain` each):
`desky.work` and `www.desky.work` in prod, `www-stage.desky.work` in stage.
The apex keeps its Email Routing MX/TXT records; a Workers custom domain adds
only its own address records.

## Departures from the design

1. **Turns reach the `ThreadAgent` without a Queue** (design §4 step 5). The
   gateway hands the turn to agent-runtime over a service binding; the DO
   persists it in its SQLite FIFO (deduped on the Slack event ts), returns,
   and its alarm runs the loop. Same decoupling — Slack is acked after a
   durable write, turns run in order per thread, minutes per run — and no
   Queue to provision with a deploy token whose scopes are not ours to see.
2. **No KV in the Slack hot path** (design §4 steps 1–2). The installation
   lookup is one D1 read; event dedupe is the ThreadAgent's unique event ts.
3. **Tool grant routes live in bots-worker** (design §3), beside the config
   they belong to (the architecture doc lists tool grants under bots-worker);
   connectors-worker owns servers and discovery.
4. **The vault is a module** (`@saas/db/agents/vault`) imported by the three
   Workers that hold `VAULT_KEK_V1` (config-worker, agent-runtime,
   slack-gateway, plus connectors for bearer tokens), not an RPC surface on
   config-worker.
5. **BYOK reaches AI Gateway by the URL the AI binding gives**
   (`env.AI.gateway(id).getUrl()`), so the runtime holds no account id (#9).
6. **Thread compaction is a bounded digest**, not a model summary: past 40
   messages the oldest fold into a 6 KB digest the next turn reads.
7. **`approve` grants were refused in AD1**; AD-8 (#18) made them real in
   Slack. The playground still refuses them: there is no one to ask.
8. **Solo mode is off** (`SOLO_MODE=false`, `NEXT_PUBLIC_SOLO_MODE=false`):
   the baseline shipped single-user; agentdesk needs orgs and projects.
9. **New**: `@saas/worker-kit` (auth, envelopes, audit for the new Workers)
   and `@saas/agent-core` (the ported loop, policy, model router).

## Fixes made along the way

- AD-47: the free plan held 3 projects, and a project is an agent, so a
  fourth agent (seven relay agents requested over MCP) failed with "Your
  plan's project limit has been reached". The free plan's `limit.projects`
  is now 15 (catalog and fallback), and migration 370 raises orgs' stored
  plan rows from 3 to 15; overrides and paid tiers are untouched.

- BASE-3 (#2): the bootstrap was given subdomain `rahulvarghesepullely`, but
  the account's `openproduct` Cloudflare connection deployed the fleet to
  `*.openproduct.workers.dev`.
- AD-11 (#7): a new Worker's bindings named Workers added in the same
  landing (Cloudflare 10143); fleet-stubs now runs in their pre-deploy.
- AD-12 (#9): `CLOUDFLARE_ACCOUNT_ID` was bound twice, which failed `orun
  plan` on main; the agent Workers' rendered `wrangler.jsonc` is gitignored.
- AD-2 (#5): the console's form resolver picked up zod 4 by hoisting;
  pinned to zod 3 with `packageExtensions`.
- AD-26 (#29): a change to a shared package did not redeploy the Workers that
  bundle it, so policy-worker ran the baseline's permissions and an agent's
  page said not found; every Worker now lists its packages as build inputs.

