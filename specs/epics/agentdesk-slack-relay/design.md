# agentdesk-slack-relay — design

## §1 Who is who

- **Admin**: an agentdesk member allowed `provider_key.manage` on the org
  (the same check that guards the Slack connection today).
- **Connector**: the person who connected an MCP client (`agent_mcp_clients.granted_by`).
  Today only they approve that client's calls in the console (AD5).
- **Linked person**: an agentdesk person with a Slack account linked to them
  in a Slack workspace the org has connected (§2).
- **Relay**: one Claude session's line to Slack: an agent, a channel, one
  thread, its questions and the human replies in it (§5).

## §2 Slack account links

`slack_person_links (org_id, team_id, slack_user_id, person_id, linked_at)`,
unique on `(team_id, slack_user_id)` and on `(org_id, team_id, person_id)`.

A link is made in one of two ways, neither needing a new Slack scope or a
Sign in with Slack setup:

1. **At install.** `oauth.v2.access` returns `authed_user.id`, the Slack user
   who approved the install; the OAuth state carries the agentdesk person who
   started it. The callback links the two.
2. **From Slack.** Someone who clicks an approval button, or types
   `/agent link`, and is not linked gets a private reply with a one-time link
   (`slack_link_tickets`: random token, team, Slack user, 15 minutes, used
   once). Opening it in the console, signed in, links that Slack user to the
   person who opened it, in the org that owns the workspace. The console
   shows the Slack name and asks "Link this Slack account to you?" first.

A person can unlink in the console (Settings → Slack). Unlinking removes them
from Slack approvals immediately; it does not remove them from the channel.

## §3 The management channel

`org_management_channels (org_id PK, team_id, channel_id, created_by_app, updated_at)`.

- **At onboarding** (the shared app's OAuth callback, first install for the
  org): the app creates a private channel `agentdesk-admins` (or
  `agentdesk-admins-2`… if taken) with `conversations.create
  is_private=true`, invites the linked admins it knows (at first: the
  installer), posts a short pinned explanation, and stores it.
- **Later admins** are invited when they link (§2) and pass the admin check.
  Admins are never removed by the app; Slack's own membership rules apply.
- **Settings → Slack** shows the channel and lets an admin pick another
  private channel the app is in, or create it again if it was archived.
- **Scope.** Creating a private channel and inviting needs `groups:write`,
  added to `SHARED_SCOPES`. Workspaces connected before this need to re-run
  the install once; until they do, approvals stay console-only and Settings
  says why. Bring-your-own apps keep their own scopes and get no channel.
- One management channel per org. An org with several workspaces uses the
  first one it connected; Settings can move it.

## §4 Approvals in Slack

Every approval an MCP connection creates (`agent_mcp_approvals`, AD5/AD6) is
also posted to the management channel as a card:

```
[client name] wants to <tool> on <agent>          (requested 2 min ago)
+ getWeather (built-in): allow                    ← the same change lines as the console (AD-39)
[Approve] [Deny] [Review in agentdesk ↗]
```

- The buttons carry only the approval id and the decision
  (`agentdesk_approval_{approve,deny}`), like prompts (AD-42).
- **Who may decide.** The clicker must be a linked person (§2) who is the
  connector of that client **or** an admin of the org. Anyone else gets a
  private "You can't approve this" (or the link offer, if unlinked) and
  nothing changes. The console's approve route accepts admins too, so both
  places follow one rule.
- **Once.** The decision goes through the same function as the console
  (`decideMcpApproval`, factored out of `agent-mcp-worker/src/admin.ts`):
  the status moves from pending in one statement, a second click is told
  "Already approved by @x".
- **After.** The card is replaced with the outcome ("Approved by @x · tool
  ran" / "Denied by @x"), and the audit log records the decision with the
  person and `via: slack`.
- **Review** opens the agent's MCP tab in the console with the approval
  highlighted (`/agents/<prj>?tab=mcp&approval=mca_…`).
- Publishing is never on a card.

## §5 Creating agents over MCP asks first

`builder_agent_create` becomes ask-first unless the connection was granted
**create without asking** (`agent_mcp_clients.create_freely`, off by default,
set on the consent screen or the connection's settings). Approvals today
belong to a project; a creation has none yet, so `agent_mcp_approvals.project_id`
becomes nullable (the table is rebuilt) and an org-level approval shows in
Settings → MCP connections and in the management channel.

**The relay bundle.** `relay_start(create: {name, channel})` asks for one
approval that, when approved, does all of: create the agent from the
`relay` template (name, avatar from the name), bind it to the channel with
trigger `relay` (present, never answers by itself; design §6), and set
`slack.post` to `allow` for that connection on that agent. The relay then
starts without another step.

## §6 Relays

`agent_relays (id, org_id, project_id, client_id, team_id, channel_id,
thread_ts, title, status open|paused|stopped|ended, status_line,
status_ts, created_at, last_seen_at, ended_at)`.

`agent_relay_events (id, relay_id, kind reply|answer|control|reminder|expired,
slack_user, text, prompt_id, ts, created_at)`: what `wait` returns, in order.

Tools (in `agent-mcp-worker`, capability `slack.post`, for the client that
owns the relay only):

| Tool | Does |
|---|---|
| `relay_start(title, agent?, channel?, create?)` | Picks the agent and channel (below), posts a header message, returns `rly_…` and the thread. |
| `relay_update(relay, text, status?)` | A reply in the thread; `status` edits the header's status line in place ("step 3/7 · running tests"). |
| `relay_ask(relay, question, buttons?, expires_in_minutes?)` | A question in the thread: with buttons it is an AD-42 prompt owned by the relay; without, the next human reply in the thread is its answer. |
| `relay_end(relay, summary)` | Posts the summary, withdraws open questions, marks the header "Ended". |
| `wait(relay?, cursor?)` | §7. |

**Choosing the agent and channel** when `relay_start` is called without them:
exactly one agent on the connection that is in exactly one channel → use it
and say so; several → return the choices and the instruction "ask the user
which agent and channel"; none, or the user asked for a new one → return
"offer to create a relay agent with `create`". Creation is §5.

**Replies.** The gateway already receives channel messages (AD3). A message
in the thread of an open relay is recorded as a relay event and **not**
handed to the agent's runtime; a relay agent (binding trigger `relay`) never
answers by itself. Only messages by people count (bots and the agent's own
posts are skipped). Messages are untrusted content, returned as data.

**Isolation.** A relay belongs to one MCP client. Another client gets "No such
relay", like prompts (AD-44).

## §7 Waiting

`wait(relay?, cursor?)`:

- Holds for up to 25 s, returning as soon as an event lands. Events are
  returned after `cursor` (the last event id seen); with no relay it covers
  every open relay of the client, so a resumed or new session picks up.
- **Small when nothing happened**: `{"open":true,"cursor":"…"}`.
- **The ten-minute hand-over.** The relay remembers when the current wait
  began (the first `wait` after an event or a question). Once ten minutes
  pass without an event, `wait` returns
  `{"open":true,"handover":"Stop polling. Tell the user you are waiting in Slack. Schedule a check every 10 minutes with the loop prompt: check agentdesk relay rly_… and continue the task."}`.
- **Too soon.** After the hand-over, a `wait` sooner than five minutes after
  the previous one answers at once without holding, so a client that keeps
  polling costs little.

The `relay` MCP prompt (§9) states the same procedure, so the model does not
have to infer it.

## §8 Control, reminders, expiry (SR3)

- **Control**: a reply in the thread that is exactly `stop`, `pause`,
  `resume` or `status` (optionally after the agent's mention) is a `control`
  event. `stop` also ends the relay and withdraws its questions; `pause`
  marks it paused. The prompt says the session must obey them.
- **Reminders**: a question open longer than the relay's `remind_after`
  (default 30 min) sends one DM to the people who may answer it (or, with no
  "only" list, to the person who connected the client, if linked). Sent by
  the gateway's cron (`scheduled`, every 5 min).
- **Expiry**: when a relay question expires, `wait` returns an `expired`
  event: "no answer; use the safe default or stop".
- **Console**: Settings → Relays lists open and recent relays (title, agent,
  channel, open questions, last activity, link to the thread). The agent
  gallery gains a "Claude relay" template.

**Not in this epic (SR4, later):** a local `agentdesk wait` CLI that a session
runs in the background and that exits on an answer, and a local channel
bridge (`claude/channel`, permission relay to Slack buttons). Both need a
per-client event stream; this design keeps `agent_relay_events` ordered so a
stream can be added on top.

## §9 Instructions and the relay prompt

- `initialize.instructions` gains three sentences: what relay is, that it is
  used only when the user asks ("use the agentdesk relay", or the `relay`
  prompt), and the waiting rule.
- `prompts/list` offers `relay` (arguments `agent`, `channel`, both
  optional); Claude Code shows it as `/mcp__<server>__relay`. `prompts/get`
  returns the procedure: start, update at milestones, ask in the thread,
  wait and hand over at ten minutes with the loop prompt, obey control
  messages, end with a summary. The capability `prompts: {}` is advertised.

## §10 Out of scope

- Publishing from Slack.
- Relaying from plain claude.ai chat (it has no scheduled wake-ups).
- Relay agents running a model of their own.
