# agentdesk-slack-relay — implementation plan

Milestones land in order. Each task is one pull request: `pnpm typecheck`,
the touched packages' tests, merged when green, verified on stage after the
deploy, then the next task starts. Schema changes are new numbered
migrations registered with their checksum.

## SR0 — the spec (SR-1)

This doc set and `tasks/SR-1…SR-8`.

**Done when** the files are on `main`.

## SR1 — management channel and Slack approvals

### SR-2 — Slack account links and the management channel

Migration: `slack_person_links`, `slack_link_tickets`,
`org_management_channels`. `groups:write` in `SHARED_SCOPES`. The OAuth
callback links the installer and creates the private channel (design §2–3).
`/agent link` and the unlinked-click offer post a one-time link; the console
page `/slack/link?t=…` confirms it. Settings → Slack shows the links and the
channel, and can pick another private channel.

**Done when**
- a test install links the installer, creates `agentdesk-admins` private and invites them (Slack API stubbed)
- a ticket links once, expires after 15 minutes, and cannot link into another org
- on stage, the existing workspace's Settings shows "reinstall to create the management channel"; after the reinstall (your click), the channel exists with you in it

### SR-3 — approval cards

Every new MCP approval posts a card to the management channel; the gateway's
interactivity handles `agentdesk_approval_*` with the §4 rules through a
shared `decideMcpApproval` (in `packages/db/src/agents` or `agent-mcp-worker`,
reached over the service binding). The console approve route accepts admins.

**Done when**
- tests: connector approves; admin approves; a linked non-admin is refused; an unlinked clicker gets the link offer; a second click is "already decided"; the card is replaced with the outcome
- on stage, a builder change asked over MCP appears in `#agentdesk-admins` and approving it there applies it

### SR-4 — creating agents asks first

`agent_mcp_approvals.project_id` nullable (table rebuild); `create_freely` on
clients (consent checkbox, granted only by an org admin); `builder_agent_create`
ask-first otherwise; org approvals in the console (Connections) and on cards.
The relay bundle approval moved to SR-6: it binds the agent with trigger
`relay`, which SR-5 adds.

**Done when**
- tests: creation without `create_freely` waits for approval and creates on approve; with it, creates at once; only an admin can grant `create_freely`
- on stage, asking over MCP to create an agent shows a card; approving creates it

## SR2 — the relay

### SR-5 — relays and replies

Migration: `agent_relays`, `agent_relay_events`; binding trigger `relay`
(excluded from the one-binding-per-channel index). Tools `relay_start`,
`relay_update`, `relay_ask`, `relay_end`. The gateway records human replies
in a relay's thread as events and never hands them to the runtime. Relay
questions with buttons are prompts owned by the relay.

**Done when**
- tests: start posts a header and a thread; update replies and edits the status line; a typed reply becomes an event; a click becomes an `answer` event; another client cannot see the relay; a relay agent never answers by itself
- on stage, a session's relay thread shows updates and the status line

### SR-6 — wait, the relay prompt, choosing the agent

`wait` (design §7), `prompts/list` / `prompts/get` with `relay`,
`instructions` text, `relay_start` choice logic and the `create` path: one
approval that creates the relay agent, binds it with trigger `relay` and
allows `slack.post` for the client (moved here from SR-4).

**Done when**
- tests: wait returns an event as soon as it lands; returns `{open:true}` small; hands over after ten minutes; answers at once when polled too soon after the hand-over; covers all open relays with no id
- on stage, a new Claude session told "use the agentdesk relay" asks which agent, posts, and after a reply in Slack continues

## SR3 — polish and safety

### SR-7 — control, reminders, expiry

Control events; the gateway cron sends reminders; expired questions become
events.

**Done when** tests cover stop / pause / resume, one reminder per question,
and an `expired` event; on stage, typing `stop` in a relay thread ends it.

### SR-8 — console and the status

Settings → Relays; the "Claude relay" template in the gallery; the epic's
IMPLEMENTATION-STATUS written as shipped.

**Done when** the list renders from the API (unit-tested model), the
template creates a relay agent, and the status file says what shipped.
