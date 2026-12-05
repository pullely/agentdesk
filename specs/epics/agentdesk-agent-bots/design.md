# agentdesk-agent-bots — design

Four new bounded contexts on Cirrus — `bots`, `slack-gateway`,
`agent-runtime`, `connectors` — plus a `vault` inside `config-worker`.
Everything generic (identity, orgs, members, RBAC, projects and environments,
metering, billing, audit events, webhooks, the edge, the console) is the
baseline's and is reused unchanged.

## 1. Tenancy

Cirrus models **org → projects → environments**. agentdesk keeps the org and
the project and drops the environment from the product (revised in AD-13,
2026-12-01):

| Concept the user sees | What backs it | Owner |
|---|---|---|
| **Organization** — the customer: members, roles, plan, model keys, connectors, **Slack connections** | Cirrus organization (`membership-worker`) | existing |
| **Agent** — one bot: name, avatar, instructions, model, tool grants, channels, MCP access | **one Cirrus project per agent**, created and archived with it; the word "project" never appears in the UI | existing + `bots-worker` |
| **Draft** and **published versions** of an agent | `bots_config_versions` (one draft, immutable published history, roll back) | `bots-worker` |
| **Slack connection** — a Slack workspace connected to the org | `slack_installations` (org-owned) | `slack-gateway-worker` |
| **Channel** — where an agent answers, and whether it runs the draft or the published version | `slack_bindings` | `slack-gateway-worker` |

- **Agent = project.** The project keeps what it already gives: per-agent
  roles (`project_admin` on one agent only), usage and billing per agent
  (`metering` resource id), an audit subject. A new agent creates its
  project; deleting the agent archives it. Grouping agents later is tags,
  not another level.
- **No environments for agents.** Stage/prod remain how agentdesk itself is
  deployed, nothing more. What a user meant by "stage" is the **draft**: the
  test chat, and any channel bound with *runs the draft* (e.g.
  `#ops-sandbox`). Every other channel runs the **published** version.
  `slack_bindings.env` (`stage`/`prod`) is read as `runs: draft|published`;
  the column is renamed `runs` in the AD-14 migration. No
  `projects_environments` rows are created for agents.
- **Slack is connected to the organization**, never to an agent or a
  person. One org may connect several workspaces; **a Slack workspace (team)
  belongs to one org at a time** — a second org's install is refused, naming
  the org that holds it, so two customers' agents can never share a
  workspace. The installer is recorded but the connection outlives them;
  only `provider_key.manage` holders disconnect it. Enterprise Grid keeps
  `enterprise_id` for later.

Rules, enforced in three places:

1. **Every D1 row carries `org_id`**, and `project_id` where it applies; every
   repository query filters on it.
2. **Every Durable Object name is prefixed `org_id:project_id`** —
   `ThreadAgent` is `org:project:team:channel:thread_ts`, `McpSession` is
   `org:server` (or `org:server:slack_user` for user-scoped tokens).
3. **`policy-worker` checks every console and API call.** New permissions,
   deny by default:

| Permission | Grants | Default roles |
|---|---|---|
| `bot.config.write` | edit a bot's profile and draft config, run the playground | owner, admin, developer |
| `bot.publish` | publish a config version to prod, roll back | owner, admin |
| `connector.manage` | add/remove MCP servers, sync tools, edit grants | owner, admin |
| `provider_key.manage` | add/verify/rotate/remove BYOK model keys, connect Slack | owner, admin |
| `run.read` | list runs and read their step traces | owner, admin, developer, viewer |

**Config is versioned and immutable once published.** A thread pins the
version it started with, so an edit mid-conversation never changes a turn in
flight.

## 1b. An agent's identity in Slack: shared app first, its own app as an upgrade

- **Default — no manifest, no registration.** A new agent answers through
  the org's connection to the shared **agentdesk** app as soon as it is
  published, with its own name and icon on every message
  (`chat:write.customize`). This keeps "first answer in one sitting".
  Constraint: every agent shares one @handle, so a channel binds **one**
  agent for @mentions; a second agent in that channel is reached with
  `/agent <name>`.
- **Upgrade — "Give this agent its own Slack app"** (paid tier, from the
  agent's Channels tab): its own @handle, avatar, DMs and App Home.
  1. agentdesk **generates the agent's manifest**: display name,
     description, minimal bot scopes, and request URLs scoped to the agent
     (`/slack/apps/{agent}/events`, `/commands`, `/interactivity`,
     `/oauth/callback`).
  2. **Preferred:** the admin pastes a Slack *app configuration token*
     once (short-lived, never stored after use); agentdesk calls
     `apps.manifest.create`, then the admin clicks **Install** and OAuth
     returns the bot token — no credential is copied by hand. The app's
     client secret and signing secret come back from the API and go to the
     vault.
  3. **Fallback:** "Create in Slack" opens Slack's create-from-manifest
     page with the manifest prefilled (exact link format verified before
     build), the admin installs, then pastes the bot token and signing
     secret.
  4. Both store an installation with `mode = byo`, `project_id` = the agent,
     secrets in the vault; routing is by `api_app_id`. Removing the upgrade
     returns the agent to the shared app.

## 2. The resources

Id prefixes follow the baseline's `<prefix>_<ulid-ish>` convention.

```
bots_profiles                           one row per project
  project_id      text PK    prj_…
  org_id          text       org_…
  display_name    text
  description     text
  avatar_url      text       (R2 upload later; a URL for now)
  created_at, updated_at

bots_config_versions                    immutable once status=published
  id              text PK    bcv_…
  org_id, project_id
  version         integer    1,2,3… per project
  status          text       draft | published | superseded
  system_prompt   text       may use {{user_name}} {{channel}} {{date}} {{bot_name}}
  model_ref       text       "workers-ai:@cf/moonshotai/kimi-k2.6" | "openai:gpt-4o" | "anthropic:claude-…"
  provider_key_id text NULL  llm_provider_keys.id for BYOK
  params_json     text       { temperature, maxSteps, maxOutputTokens }
  tool_grants_json text      denormalised snapshot of connectors_grants at publish
  policy_ref      text       "builtin:v1" (the ported Rego bundle)
  created_by, created_at, published_at
  UNIQUE(project_id, version)

slack_installations                     shared and BYO apps alike
  api_app_id, team_id   PK (composite)
  org_id
  enterprise_id   text NULL
  mode            text       shared | byo
  project_id      text NULL  set for a BYO app (one bot)
  bot_user_id     text
  bot_token_secret_id   text  vault_secrets.id
  signing_secret_id     text  vault_secrets.id (BYO; the shared app's is a Worker secret)
  scopes          text
  status          text       active | revoked
  installed_by, created_at, updated_at

slack_bindings
  id              text PK    sbd_…
  org_id, team_id
  channel_id      text NULL  NULL = the bot's DMs
  project_id
  trigger         text       mention | all | command
  UNIQUE(team_id, channel_id, trigger)

llm_provider_keys
  id              text PK    lpk_…
  org_id, provider (openai|anthropic|google|openai-compatible), label, base_url NULL
  secret_id, last4, status (unverified|valid|invalid), last_verified_at

connectors_servers
  id              text PK    mcs_…
  org_id, name, url, transport (streamable-http|sse)
  auth_type       text       none | bearer | oauth | user-oauth
  secret_id       text NULL
  status          text       active | error | disabled
  tools_cache_json text      [{ name, description, inputSchema, descriptionHash }]
  tools_synced_at, last_error

connectors_grants
  id              text PK    mcg_…
  org_id, project_id, server_id
  tool_name       text       a tool name, or "*"
  mode            text       allow | approve | deny
  arg_constraints_json text NULL  { "<arg>": "<glob>" }
  description_hash text NULL the tool description hash the admin approved
  UNIQUE(project_id, server_id, tool_name)

connectors_user_tokens   (AD2)
  org_id, server_id, slack_user_id, secret_id   PK(server_id, slack_user_id)

vault_secrets
  id              text PK    vsc_…
  org_id, purpose (llm_key|slack_bot_token|slack_signing_secret|mcp_token|mcp_oauth)
  ciphertext, iv           base64, AES-256-GCM under the org's DEK
  created_at, rotated_at

vault_org_keys           (per-org DEK, wrapped)
  org_id PK, dek_wrapped, dek_iv, kek_version, created_at

agent_runs
  id              text PK    run_…
  org_id, project_id, config_version_id, env
  source          text       slack | playground | api
  team_id, channel_id, thread_ts, slack_user_id   (NULL for playground)
  model, status (running|completed|failed|suspended)
  tokens_in, tokens_out, cost_micros, latency_ms, error
  started_at, finished_at

agent_run_steps
  run_id, seq     PK
  org_id
  kind            text       llm | tool | approval
  tool, policy_decision (allow|deny|approve), duration_ms
  redacted_io_json text     inputs/outputs truncated to 2 KB, secrets scrubbed
```

Inside each `ThreadAgent` (DO SQLite): `messages(role, content, ts)`, a
compacted `summary`, the pinned `config_version_id`, the FIFO `turns` queue,
`pending_approvals`, and the reply message `ts` being streamed into. Idle
threads expire after 30 days by alarm.

**Vault.** A per-org 256-bit data key (DEK) encrypts each secret with
AES-GCM (WebCrypto). The DEK is wrapped by a key-encryption key (KEK) held as
the `VAULT_KEK_V1` Worker secret on `config-worker` and `agent-runtime-worker`
(base64, 32 bytes); `kek_version` allows rotation to `VAULT_KEK_V2` with a
rewrap job. `config-worker` encrypts and stores; only `agent-runtime-worker`
(models, MCP) and `slack-gateway-worker` (Slack tokens) decrypt, per call,
in memory, never logged. The API returns a secret's `label` and `last4`, never
its value.

## 3. The API

Envelopes follow the baseline's `{ data, meta }` / `{ error: { code,
message } }`. All routes under `/v1/organizations/{org}` go through
`api-edge` (session or API key) and are authorised in the owning Worker by
`policy-worker`.

```
# bots-worker — profile, config, publish, playground          perm
GET    /v1/organizations/{org}/projects/{project}/bot                     run.read
PUT    /v1/organizations/{org}/projects/{project}/bot                     bot.config.write
GET    /v1/organizations/{org}/projects/{project}/bot/versions            run.read
GET    /v1/organizations/{org}/projects/{project}/bot/draft               run.read
PUT    /v1/organizations/{org}/projects/{project}/bot/draft               bot.config.write
POST   /v1/organizations/{org}/projects/{project}/bot/publish             bot.publish
POST   /v1/organizations/{org}/projects/{project}/bot/rollback {version}  bot.publish   (AD3)
POST   /v1/organizations/{org}/projects/{project}/bot/playground {messages}  bot.config.write
GET    /v1/organizations/{org}/projects/{project}/runs                    run.read
GET    /v1/organizations/{org}/runs/{run}                                  run.read

# config-worker — model keys (vault)
GET    /v1/organizations/{org}/model-keys                                  provider_key.manage
POST   /v1/organizations/{org}/model-keys {provider,label,key,baseUrl?}    provider_key.manage  (verified on save)
POST   /v1/organizations/{org}/model-keys/{id}/verify                      provider_key.manage
DELETE /v1/organizations/{org}/model-keys/{id}                             provider_key.manage

# connectors-worker — MCP servers and grants
GET    /v1/organizations/{org}/connectors                                  connector.manage
POST   /v1/organizations/{org}/connectors {name,url,authType,token?}       connector.manage
POST   /v1/organizations/{org}/connectors/{id}/sync                        connector.manage
DELETE /v1/organizations/{org}/connectors/{id}                             connector.manage
GET    /v1/organizations/{org}/projects/{project}/grants                   run.read
PUT    /v1/organizations/{org}/projects/{project}/grants [{serverId,tool,mode,argConstraints?}]  connector.manage

# slack-gateway-worker — installations and bindings (authenticated, via api-edge)
GET    /v1/organizations/{org}/slack/installations                         provider_key.manage
POST   /v1/organizations/{org}/slack/install-url                           provider_key.manage  → Slack OAuth URL with signed state
DELETE /v1/organizations/{org}/slack/installations/{team}                  provider_key.manage
GET    /v1/organizations/{org}/projects/{project}/slack/bindings           run.read
PUT    /v1/organizations/{org}/projects/{project}/slack/bindings           bot.config.write

# slack-gateway-worker — public ingress (its own workers.dev host, NOT behind api-edge)
POST   /slack/events          Events API (url_verification, event_callback)
POST   /slack/interactivity   block actions (approvals, AD2)
POST   /slack/commands        /agent <bot> <text>
GET    /slack/oauth/callback  OAuth v2 install → slack_installations
GET    /health
```

Error codes added: `bot_not_found`, `config_immutable`, `no_draft`,
`model_key_invalid`, `connector_unreachable`, `connector_url_refused` (SSRF),
`slack_not_configured`, `quota_exceeded`.

## 4. The request lifecycle

1. **Slack → `slack-gateway-worker` `/slack/events`.** Read `api_app_id` and
   `team_id` from the raw body; look up the installation (KV, falling back to
   D1). Verify the HMAC (`v0:<ts>:<body>`, WebCrypto, ±5 min) with that app's
   signing secret — the shared app's from its Worker secret, a BYO app's from
   the vault. Nothing is parsed further before this passes.
2. **Dedupe and ack.** `event_id` into KV with a 1-hour TTL; a repeat or an
   `X-Slack-Retry-Num` gets `200` + `X-Slack-No-Retry: 1`; the bot's own
   messages are dropped. Answer `200` in milliseconds.
3. **Resolve the bot.** An @mention in a bound channel → that binding's
   project; a DM → the team's DM binding; `/agent <bot>` → the project by
   slug. No match, no reply.
4. **Check quota** (`metering-worker`, cached 60 s). Over the limit → one
   ephemeral notice (AD3 enforces; AD1 records).
5. **Enqueue** `{ org, project, env, configVersionId, team, channel,
   threadTs, user, text, eventTs, apiAppId }` on the `agent-turns` Queue.
6. **Queue consumer → `ThreadAgent`.** The DO appends the turn to its FIFO
   and processes turns one at a time; the first turn pins the published config
   version.
7. **Build context.** History from DO SQLite (Slack's `conversations.replies`
   only on a cold thread), compacted to a summary past 40 messages; the
   system prompt with its variables rendered, an admin preamble that a bot
   prompt cannot remove, a per-user identity line, and the granted tools.
8. **Agent loop** — the ported ai-slackbot loop (AI SDK `streamText`,
   `stopWhen: stepCountIs(maxSteps)`). Every tool call passes the OPA WASM
   policy with the bot's grants as input: **allow** → run it (built-in, or
   MCP via `McpSession`); **approve** → AD2 posts Approve/Deny and suspends;
   AD1 treats `approve` as deny with a reason; **deny** → a refusal to the
   model.
9. **Stream the reply.** Post "is thinking…" in the thread, then
   `chat.update` it every ~1 s of new text; the final edit carries the
   ai-slackbot tool footer. Bot identity per message via
   `chat:write.customize` (`username`, `icon_url`).
10. **Record the run.** `agent_runs` + `agent_run_steps` to D1,
    `bot.run.completed` to `events-worker`, a usage record (runs, tokens,
    tool calls) to `metering-worker`.

The **playground** runs the same loop in `agent-runtime-worker` over RPC from
`bots-worker`, on the draft config, returning the reply and the step trace
instead of posting to Slack (`source = playground`).

## 5. The model layer

`resolveModel(org, config)` in `packages/agent-core` returns an AI SDK
`LanguageModel`:

| `model_ref` | Provider | Who pays | Metering |
|---|---|---|---|
| `workers-ai:<id>` (default `@cf/moonshotai/kimi-k2.6`) | `workers-ai-provider` on the `AI` binding, `gateway: { id }` | Sourceplane | tokens against the plan's budget |
| `openai:<id>` | `@ai-sdk/openai`, `baseURL` = the AI Gateway's `openai` endpoint | customer (BYOK) | runs and tool calls; tokens recorded |
| `anthropic:<id>` | `@ai-sdk/anthropic` via the gateway's `anthropic` endpoint | customer | same |
| `openai-compatible:<id>` | `@ai-sdk/openai` with the key's `base_url` (AD3) | customer | same |

Every call carries `cf-aig-metadata: {org, project, run}`; one gateway per
environment (`agentdesk-stage`, `agentdesk-prod`), created on first use by
the account (AI Gateway auto-creates a gateway named in the request). Workers
AI models are allow-listed to tool-calling ones. Keys are verified on save
with a model-list call.

## 6. MCP connectivity — agents as MCP clients

The org registers a remote MCP server once (`connectors_servers`); each bot
is granted a subset of its tools (`connectors_grants`). `agent-runtime` is
the MCP client: the AI SDK MCP client over Streamable HTTP, inside the
`McpSession` DO hosted by `connectors-worker`, so connections and refreshed
tokens are reused across turns.

- **Discovery:** `tools/list` on add and on `sync`, cached in
  `tools_cache_json` with a hash per description. A changed description
  clears that tool's `description_hash` match, and the grant stops applying
  until an admin re-approves it (tool poisoning guard).
- **Only granted tools reach the model.** Grants compile into the OPA input:
  `{ grants: { "<server>/<tool>": { mode, argConstraints } } }`.
- **Safety rails:** `https` only; refuse private, loopback, link-local and
  `*.workers.dev`-of-another-tenant hosts (resolved at add and at call); 15 s
  per call; 64 KB output cap; tool output is wrapped as untrusted content in
  the prompt; max steps per turn; at most 8 concurrent MCP sessions per org.
- **Built-in tools** (the ported ai-slackbot set — getWeather, throwDice,
  sandboxed bash/readFile/writeFile, searchWeb with a BYO Exa key) are
  offered through the same grant model as a server named `builtin`.

## 7. Agents over MCP — every agent is also an MCP server

Anything an agent can do in Slack, a client connected over MCP can do **as
that agent**: Claude Code, Cursor, another company agent, a script. The
agent stays the unit of identity, permission and audit; MCP is a second door
to it, beside Slack.

**The server.** A new `agent-mcp-worker` serves Streamable HTTP at
`https://<agentdesk>/mcp` (one endpoint for every org). A connection belongs
to the person who authorised it and is granted **the agents they pick**
(AD-15, 2026-12-01):
- **OAuth 2.1** (the MCP authorization spec, with dynamic client
  registration): the consent screen lists the agents the person can act on,
  with the one they came from pre-ticked; they tick one or several. An
  explicit **"All agents I can access, including future ones"** option exists,
  off by default, and an org admin can disable it for the org.
- **Agent API keys** for headless clients: a service principal granted the
  same kind of agent list, created from an agent's MCP tab, shown once.
- **The ceiling is always the person.** A connection never reaches an agent
  its person cannot (a viewer-only agent is greyed out), and it loses an
  agent the moment the person does — access is re-checked on every call,
  not frozen into the token. Each agent still applies its own MCP
  capabilities (§ below), so two agents on one connection may allow
  different things.
- **Calling with several agents:** `agent_list()` returns the granted
  agents; every other tool takes an `agent` argument (optional when only one
  is granted). Revoking from any granted agent's MCP tab removes that agent
  from the connection; revoking from the org's Connected clients list ends
  it.

**The tools**, offered only when the capability is on and filtered by the
agent's grants:

| Tool | Capability | Reads / writes |
|---|---|---|
| `inbox_list({since?, kind?})` — messages that @mention the agent, DMs to it, and new replies in threads it is in | `slack.read` | read |
| `thread_read({channel, thread_ts})` — a thread **the agent is part of** | `slack.read` | read |
| `channel_list()` — channels the agent is bound to or a member of | `slack.read` | read |
| `message_post({channel, text, thread_ts?})` — post as the agent | `slack.post` | write |
| `reaction_add({channel, ts, name})` | `slack.post` | write |
| `agent_ask({question, thread?})` — run the agent itself (its instructions, model and tools) and return its answer | `agent.ask` | runs a turn |
| the agent's granted tools (built-in and connector), re-exposed under the same names | `tools.use` | as granted |

**The boundary — where the agent is present, nothing wider.** Reads are
limited to mentions of the agent, its DMs, threads it has posted in, and
channels it is bound to; never arbitrary channel history. Writes go only to
those channels. The gateway already sees every event for bound channels;
it writes a metadata row per relevant message (`agent_inbox`: org, agent,
channel, ts, thread_ts, author, kind — no text), and text is fetched on
demand with the agent's token, or from the `ThreadAgent`'s memory for
threads it answered. Retention follows the plan (7–90 days).

**Same gate, same record.** Every MCP call goes through the agent's OPA
policy with `source: "mcp"` and the client's name in the input:
- per-capability modes on the MCP tab: **Off / Allow / Ask first**;
  defaults: `slack.read` allow, `agent.ask` allow, `slack.post` **ask
  first**, `tools.use` follows each tool's own grant (an *ask first* tool
  asks the person who authorised the client, in Slack DM);
- messages posted over MCP carry a small context line ("via Claude Code ·
  on behalf of @priya"), configurable but on by default;
- Slack text returned to a client is marked untrusted, exactly as in the
  agent loop;
- per-client rate limits (posts/minute) and the plan's run quota apply;
- every call is a run (`source = mcp`, client, granted_by) with its steps,
  in the agent's Runs.

**Data.** `agent_mcp_clients` (id, org, name, kind oauth|key, granted_by,
all_agents bool, last_used_at, revoked_at) and `agent_mcp_client_agents`
(client_id, agent/project id) — one row per granted agent, `agent_inbox` (above);
tokens in the vault. New permission `agent.mcp.manage` (owner, admin,
project admin of that agent).


## 7b. Building agents over MCP (AD6)

§7 lets a client act *as* an agent. AD6 lets it *build* agents for the person
who connected it. The two are kept apart because the first reads text other
people wrote (Slack threads, tool output): a client that can also reconfigure
agents could be talked by a planted message into widening an agent's reach.

- **A separate permission.** `agent_mcp_clients.builder` is set only when the
  person ticks "let it create and edit agents" on the consent screen. Agent
  API keys never carry it. Without it, no builder tool is listed or runs.
- **As the person, through the same APIs.** A builder tool calls bots-worker
  (or slack-gateway-worker for channels) over a service binding with the
  connecting person as the actor, so policy (`bot.config.write`,
  `project.create`, `connector.manage`), validation, plan limits and audit are
  the console's own. The call carries `x-agentdesk-via: mcp:<client>`, which
  the edge never forwards from outside.
- **Drafts only.** Edits land in the draft; the draft records that it was
  edited over MCP (`bots_config_versions.edited_via`) until a console edit
  clears it. New agents start blank: no tools, no channels.
- **Ask first, always, for reach.** Changing an agent's tools or where it
  answers creates an approval, whatever the agent's MCP capabilities say. The
  approval stores the exact change ("+ create_contact (allow)") and runs it
  only when the connecting person approves it in the console.
- **Never over MCP.** Publish, rollback, delete, and anything holding a
  secret. Publishing is the person's decision, made in the console.

| Tool | Does | Mode |
|---|---|---|
| `builder_agents` | the agents the person can edit, with draft/published state | allow |
| `builder_agent_get` | an agent's profile, draft, published version, tools, channels | allow |
| `builder_agent_create` | a blank agent (optionally with instructions and model) | allow |
| `builder_draft_update` | name, description, avatar, instructions, model, temperature, max steps | allow |
| `builder_playground` | one message to the draft, with the reply and the tools it called | allow |
| `builder_tools_available` | built-in tools and the org's connector tools | allow |
| `builder_tools_set` | the agent's tool grants | ask first |
| `builder_channels_set` | the agent's Slack bindings | ask first |

## 7c. Interactive messages: buttons, and who gets the click (AD7)

Today the only interactive message is agentdesk's own Approve/Deny card for an
ask-first tool; every other click is ignored, an agent can send only text, and
`message_post` over MCP is text only. AD7 adds one primitive — a **prompt**: a
question with 2–5 buttons, posted as an agent, whose answer goes back to
whoever asked, and only to them.

**One table, `agent_prompts`.** `id`, `org_id`, `project_id`, `team_id`,
`channel_id`, `message_ts`, `thread_ts`, `question`, `options_json` (label,
value, style), `allowed_users_json` (Slack user ids, or empty = anyone in the
channel), `asked_by` (`turn:<thread>` for the agent itself, `mcp:<client id>`
for an MCP client), `status` (`open` / `answered` / `expired` / `cancelled`),
`answer_value`, `answered_by`, `answered_at`, `expires_at` (default 24 h, at
most 7 days). The button's value carries only the prompt id and the option
index; everything else is looked up, so a click names a prompt agentdesk
posted and nothing more.

**The click.** Slack sends `block_actions` to slack-gateway-worker, which
already verifies the request signature and that the installation is the org's.
For `action_id` `agentdesk_prompt` it loads the prompt and, in one statement,
moves it from `open` to `answered` (`UPDATE … WHERE status = 'open' AND
expires_at > now`): a second click, a late click or a click by someone not in
`allowed_users` changes nothing and gets an ephemeral "already answered" /
"this isn't for you". The message is updated in place: the buttons are
replaced with "✓ Priya chose *Approve the refund*". Then the answer goes to
whoever asked:

- **The agent asked** (`asked_by turn:…`): a new turn is handed to that
  thread's ThreadAgent, as a Slack message would be: `[button] <@U…> chose
  "Approve the refund" (value: approve)` — marked as a button answer, from that
  person, so the agent's tools and policy apply as they would to a reply, and
  "ask first" tools still ask that person.
- **An MCP client asked** (`asked_by mcp:…`): the answer is kept on the prompt
  and recorded in `agent_inbox` as kind `action` with the client's id. Only
  that connection can read it; no other client or agent sees it. MCP has no
  server-initiated push here, so the client collects it: `prompt_status(id)`
  returns the answer, or waits up to 25 s for one (long-poll) before saying
  "still open"; `inbox_list kind:action` lists answers to its prompts.

**How an agent asks.** A new built-in tool, `ask_choice` (`question`,
`options` 2–5 of `{label, value?, style?}`, `only` optional Slack user ids,
`expires_in_minutes`). It needs a grant like any tool. In Slack it posts the
prompt in the current thread and ends the turn ("asked — waiting for an
answer"); the click starts the next one. In the playground (no Slack) it
returns the question as text and the run says so.

**How an MCP client asks.** `message_post` gains `buttons` (2–5 `{label,
value?, style?}`), `only` and `expires_in_minutes`. It returns the message ts
and a `prompt` id. The same `slack.post` capability, approval and rate limit
apply; a prompt that waited for approval is created when it is approved. A new
`prompt_cancel(id)` closes an open prompt the client made.

**Safety.**
- Prompts only in channels the agent is in (as `message_post` today).
- The click is matched to a prompt agentdesk created; values are opaque ids.
- Answered once, atomically; expired prompts take no clicks.
- `only` restricts who may answer; by default anyone in the channel may.
- The answer's text is untrusted input (it is a label the asker wrote, plus
  who clicked), never instructions.
- A prompt's answer is visible to its asker only: the thread for the agent, or
  the one MCP connection that posted it.

| Piece | Where |
|---|---|
| `agent_prompts`, `agent_inbox.kind` `action` | migration 290 |
| click handling, message update, routing | slack-gateway-worker |
| `ask_choice`, button turns | agent-core, agent-runtime-worker |
| `message_post` buttons, `prompt_status`, `prompt_cancel` | agent-mcp-worker |
| prompts in a run's trace | console |

## 8. The console

Org level, a new **Agents** area:
- **Slack** — connected workspaces, "Add to Slack" (shared app), uninstall.
- **Model keys** — add/verify/remove BYOK keys (label + last4), Workers AI usage.
- **Connectors** — add a remote MCP URL (none/bearer), its tools, sync, health.
- **Usage** — runs, tokens, tool calls by bot (`metering-worker`).

Project level, the project page becomes the **agent builder** (the console
calls it an agent; the project is hidden):
- **Agent** — name, description, avatar URL; system prompt editor with
  variables; model picker (only providers with a valid key); temperature;
  max steps.
- **Tools** — granted tools by server, allow / deny (ask first in AD2).
- **Channels** — bindings: channel + trigger, DMs.
- **Playground** — chat with the draft config, with the tool-call trace.
- **Runs** — list with status, model, tokens, latency; a run's step trace.
- **Publish** — publish the draft (AD1); diff and rollback (AD3).
- **Channels** also offers **Give this agent its own Slack app** (§1b).
- **MCP access** — the endpoint, connected clients (revoke), per-capability
  Off / Allow / Ask first, and Connect a client (§7).

## 9. Events, secrets and integrations

Audit events to `events-worker`: `bot.config.updated`, `bot.published`,
`bot.rolled_back`, `model_key.added|removed|verified`,
`connector.added|removed|synced`, `grant.changed`, `slack.installed|uninstalled`,
`bot.run.completed`, `tool.approval.decided`. Outgoing webhooks (optional):
`run.completed`, `tool.approval_requested`.

Worker secrets (set with `orun secrets set`, by name only): `VAULT_KEK_V1`
(config-worker, agent-runtime-worker, slack-gateway-worker),
`SLACK_SIGNING_SECRET`, `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`
(slack-gateway-worker; the shared app). Slack `app_uninstalled` /
`tokens_revoked` wipe the installation's tokens.

## 10. The alternative rejected

**Keep ai-slackbot's single Worker and add tenancy to it** — one Hono app
answering `/api/events` with `waitUntil`, a table of workspaces, and env-var
keys per tenant. Rejected: `waitUntil` caps background work at ~30 s after the
response, which a multi-step MCP tool chain exceeds; there is no place for
per-thread memory or FIFO ordering of turns; and every new tenant would need a
redeploy for its secrets. A queue plus one Durable Object per thread removes
all three, and Cirrus already provides the tenancy the single Worker would have
to reinvent.

Also rejected for now: **Chat SDK** as the Slack layer (worth it only if Teams
or Discord are near-term; the direct Events API code is smaller and proven on
Workers), and **AI Gateway stored provider keys** instead of our vault (removes
the vault from the model path but per-org keys at our tenant count need
checking against its limits; revisit in AD3).

## 11. Out of scope

- Hosted customer-written MCP servers (Workers for Platforms) — later epic.
- Teams, Discord, email channels — the `ThreadAgent` is channel-agnostic, the
  adapters are not built.
- A plain HTTP chat API (`POST /v1/bots/:id/chat`) — MCP (§7) covers it.
- Python/JS in the bash tool (Cloudflare Sandbox) — later, as a paid tool.
- A template gallery of starter agents — AD4 ships the prompts as docs only.
