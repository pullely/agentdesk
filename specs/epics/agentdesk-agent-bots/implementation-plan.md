# agentdesk-agent-bots — implementation plan

Milestones land in order. Each is one or more tasks, each task one pull
request on an `orun/<KEY>-<slug>` branch with the `Orun-Task` trailer and the
manifest block, landed when every check is green. A milestone is marked ✅
here when its "done when" list is true, and recorded in
`IMPLEMENTATION-STATUS.md` by the PR that lands its last task.

## AD0 — the spec ✅

This doc set and the first task contract, merged to `main`.

**Done when**
- the five documents are on `main` under `specs/epics/agentdesk-agent-bots/`
- `task_get agentdesk-agent-bots` shows the epic with AD0–AD4, and `AD-1` reads `done`

## AD1 — MVP (landed; see IMPLEMENTATION-STATUS for what is verified live)

The first bot that answers in Slack. Six tasks, because each new Worker is
its own deployable and the tables, the vault and the permissions must be
live before the code that reads them:

| Task | Lands |
|---|---|
| AD-2 foundations | `packages/db` migration `200_agents_foundation` (the eleven tables + `vault_org_keys`); `vault` module in `config-worker` + the model-keys routes; the five permissions in `policy-worker`; wire types in `packages/contracts`; `packages/agent-core` (the ported agent loop, `resolveModel`, the OPA bundle and its tests) |
| AD-3 bots-worker | profile, draft/published config versions, publish, runs read API; api-edge route group |
| AD-4 agent-runtime-worker | `agent-turns` Queue consumer, `ThreadAgent` DO (SQLite memory, compaction, FIFO, pinned version), streaming replies, run records, metering + audit events, playground RPC |
| AD-5 slack-gateway-worker | public `/slack/events`, `/slack/commands`, OAuth install callback, installation store (D1 + KV), per-app signature verification, dedupe, bindings, uninstall handling; shared app only |
| AD-6 connectors-worker | MCP server registry (URL + none/bearer), `McpSession` DO, tool discovery cache, allow/deny grants into OPA input, SSRF guard |
| AD-7 console | Agents area (Slack, model keys, connectors) and the bot builder (Agent, Tools, Channels, Playground, Runs, Publish) |

**Done when**
- migration `200_agents_foundation` is applied on stage and prod D1
- `POST /v1/organizations/{org}/model-keys` stores a key, answers with `last4` only, and the row's ciphertext is not the key
- `GET https://agentdesk-slack-gateway-worker-{stage,prod}.openproduct.workers.dev/health` answers 200 naming the environment
- a correctly signed `event_callback` to stage's `/slack/events` is acked in < 3 s, and a forged one is refused 401
- the playground on a draft config answers, and its run with steps is listed by `GET …/projects/{project}/runs`
- a granted tool on a registered MCP server is called from the playground; an ungranted one is never offered to the model
- the console shows the Agents area and the bot builder on stage and prod

## AD2 — approvals and catalog connectors

`approve` grants become real: the `ThreadAgent` posts Approve/Deny buttons
(only the requester, or a role named in policy, may click), persists the
pending step, suspends, and an alarm expires it; `/slack/interactivity`
resumes the run. OAuth 2.1 catalog connectors (MCP auth spec: discovery,
dynamic client registration, PKCE) for a tested few; per-Slack-user tokens
with an ephemeral "connect your account" link.

**Done when**
- an ask-first tool call posts buttons; Approve resumes the same run, Deny returns a refusal, an unanswered one expires by alarm — each recorded as an `approval` step
- a catalog connector completes OAuth from the console and its tools sync
- a user-scoped connector stores a token per Slack user and acts as that user

## AD3 — custom apps, publishing, plans

Bring-your-own Slack app per bot: a manifest generator, the console wizard,
the installation stored with `mode = byo` and its own signing secret in the
vault, routing by `api_app_id`. Publish shows a diff of draft vs published;
rollback republishes any earlier version. Plans in `billing-worker` (Polar):
bots per org, runs per month, Workers AI token budget, enforced at the
gateway with one ephemeral notice.

**Done when**
- a BYO app's events verify with its own secret and reach its bot
- `POST …/bot/rollback {version: 1}` changes the next turn's behaviour
- a free org past its monthly runs gets one ephemeral notice and no run

## AD5 — agents over MCP (proposed 2026-12-01, AD-13)

Every agent is also an MCP server (design §7): `agent-mcp-worker` with
OAuth 2.1 and agent API keys; `inbox_list`, `thread_read`, `channel_list`,
`message_post`, `reaction_add`, `agent_ask` and the agent's granted tools;
the `agent_inbox` metadata index written by the gateway; the MCP access tab;
`agent.mcp.manage`. The same OPA gate with `source: mcp`; posts default to
ask first.

**Done when**
- Claude Code connects to `…/mcp`, completes OAuth for one agent, and lists
  only the tools that agent's capabilities and grants allow
- `inbox_list` returns a message that @mentioned the agent and nothing from
  a channel the agent is not in
- `message_post` posts as the agent after the authorising person approves it,
  with the "via" line, and the call shows in the agent's Runs
- revoking the client on the MCP tab makes its next call 401

## AD6 — building agents over MCP (proposed 2026-12-05, AD-37)

An MCP client can create and configure agents for the person who connected
it (design §7b), under a separate **builder** permission that the person
ticks on the consent screen; it is off by default and never part of acting
as an agent. Builder tools run as that person through bots-worker and
slack-gateway-worker, so every console rule and policy check applies.

| Over MCP | |
|---|---|
| list agents, read an agent's config (draft vs published, tools, channels) | allow |
| create an agent (blank: no tools, no channels) | allow |
| edit the draft: name, description, avatar, instructions, model, parameters | allow |
| try the draft in the playground | allow |
| list the tools that could be granted | allow |
| change an agent's tools | always ask first — the person approves the exact change |
| change where an agent answers in Slack | always ask first |
| **publish, roll back** | **never — publishing stays manual, in the console** |
| delete an agent; secrets (model keys, connector sign-ins, Slack tokens) | never |

A draft edited over MCP says so in the console until someone edits it there.

| Task | What |
|---|---|
| AD-37 | this milestone and its contracts |
| AD-38 | the builder permission, the builder tools and their approvals (agent-mcp-worker, bots-worker, db) |
| AD-39 | the console: the builder checkbox on the consent screen, the change an approval makes, the "edited over MCP" mark |

**Done when**
- a connection without the builder permission is offered no builder tool and is refused one by name
- with it, a client creates an agent, writes its draft and runs it in the playground; nothing reaches Slack
- a tool or channel change waits for the connecting person's approval and applies only once approved
- there is no MCP tool that publishes, rolls back, deletes or touches a secret, and a draft edited over MCP is marked in the console
- on stage, Claude creates an agent over MCP and a person publishes it in the console

## AD7 — interactive messages (proposed 2026-12-05, AD-41)

Agents and MCP clients can ask a question with buttons in Slack, and the
click goes back to whoever asked, and only to them (design §7c): a new turn in
the agent's thread, or an answer the asking MCP connection collects with
`prompt_status`.

| Task | What |
|---|---|
| AD-41 | this milestone and its contracts |
| AD-42 | prompts and clicks: `agent_prompts`, slack-gateway-worker's click handling (answer once, check who may answer, update the message), routing to the asker |
| AD-43 | the agent asks: the `ask_choice` built-in tool, and a click handed to the thread as a new turn |
| AD-44 | an MCP client asks: `message_post` buttons, `prompt_status` (long-poll), `prompt_cancel`, `inbox_list kind:action`; prompts in the console's run trace |

**Done when**
- an agent granted `ask_choice` posts a question with buttons in a Slack thread; a click starts its next turn with who chose what, and it acts on it
- an MCP client posts a message with buttons and reads the click with `prompt_status`; another connection cannot see it
- a second click, a click after expiry, or a click by someone not allowed changes nothing and says why, privately
- on stage: Claude over MCP asks in #test with two buttons, someone clicks, Claude reads the answer; and an agent asks and acts on a click

## AD4 — hardening

Prompt-injection suite (tool output and Slack content that try to exfiltrate
secrets or call ungranted tools), a load test of queue + DO concurrency,
operator and user docs, the starter agent prompts, and the Slack Marketplace
submission checklist for the shared app.

**Done when**
- the injection suite runs in CI and every case is refused
- the load test report (turns/s, p95 ack latency, DO queue depth) is committed
- the docs and the Marketplace checklist are on `main`

## Sequencing note

AD-2 goes first because every later task reads its tables, its permissions
and its vault, and because `packages/agent-core` (the ported loop) is shared by
the runtime and the playground. AD-3 (bots-worker) precedes AD-4 because the
runtime loads config versions from it. AD-4 precedes AD-5 because the gateway
enqueues onto the runtime's Queue and must not ack events nobody consumes.
AD-6 can land after AD-4 in either order with AD-5; the runtime treats a bot
with no MCP grants as built-ins only. AD-7 lands last in AD1 because it is the
surface over all of them. AD2 needs AD-5's interactivity route and AD-6's
grants. AD3's BYO app needs AD-5's installation model; its quotas need
metering from AD-4. AD5 (agents over MCP) needs AD2's approvals, because
posting as the agent defaults to ask first; it can run in parallel with AD3.
AD4 hardens what exists, the MCP door included.

**AD-13 (2026-12-01) re-plan.** Agents replace projects and environments in
the product (design §1): AD-14 renames `slack_bindings.env` to `runs`
(draft|published), creates an agent's project with it, stops creating
environments for agents, and moves the console's wording; it lands before
AD2. The own-Slack-app upgrade (§1b) is AD3's BYO app, now with the
generated manifest and the configuration-token path.

A real Slack round trip needs a Slack app created by a human (the shared
app's signing secret, client id and client secret). Until it exists the
gateway answers `slack_not_configured`, and verification uses signed
synthetic events against a test installation — the same path a real event
takes past the signature check.
