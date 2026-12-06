# agentdesk-slack-relay (SR) — Implementation status

As-built ≠ intent. This file records what actually shipped.

| Milestone | State | PRs |
|---|---|---|
| SR0 — the spec | ✅ Merged 2026-12-06 | pullely/agentdesk#58 |
| SR1 — management channel and Slack approvals | ✅ Merged and deployed 2026-12-06. Live check pending: the shared stage app needs `groups:write` and a reinstall (see below) | SR-2 #59, SR-3 #60, SR-4 #61 |
| SR2 — the relay | ✅ Merged and deployed 2026-12-06 | SR-5 #62, SR-6 #63 |
| SR3 — polish and safety | ✅ Merged and deployed 2026-12-06 | SR-7 #64, SR-8 (this PR) |

## What shipped

- **Slack links (SR-2, migration 310).** The installer is linked at install (`authed_user`). Anyone else links with `/agent link`, a one-time console link (15 minutes, used once, only by a member of the org that owns the workspace), or from the private offer they get when they click an approval unlinked.
- **Management channel (SR-2).** A private `agentdesk-admins` (or `-2`…) is created at install once `groups:write` is granted. Admins who link are invited. Connections shows it, offers "reinstall" when the scope is missing, and lets an admin create it again or pick another private channel.
- **Approval cards (SR-3, migration 320).** Every MCP approval is a card with Approve, Deny and Review in agentdesk. One decision path serves the console and Slack. The gateway reaches it through agent-mcp-worker's `McpApprovals` named entrypoint, which only a service binding can call. The card is edited to the outcome however the approval was decided.
- **Creating asks first (SR-4, migration 330).** `builder_agent_create` waits for approval unless an org admin granted the connection "create without asking". Org-level requests show on Connections and as cards.
- **Relays (SR-5, migration 340).**
  - Tools `relay_start`, `relay_update` (status line on the header), `relay_ask` (buttons or free text) and `relay_end`.
  - People's replies in the thread and clicks on its questions become events. They never reach the agent's runtime.
  - Binding trigger `relay`: present, never answering, and any number per channel.
  - Where posting asks first, `relay_start` is the one approval for the whole relay.
- **wait and the relay prompt (SR-6, migration 350).**
  - `wait` returns at once on an event and is tiny when nothing happened. After ten minutes it hands over to a check every ten minutes, with the loop prompt; checks after that are quick, and "too soon" within five minutes. With no cursor it returns what the connection hasn't been given.
  - `prompts/list` offers `relay` (`/mcp__<server>__relay`), and `initialize` instructions describe relaying.
  - `relay_start` with no agent or channel uses the only place, asks which, or offers a relay agent. The relay-agent bundle is one approval: create, bind with `relay`, grant posting to the connection, start the relay.
- **Control, reminders, expiry (SR-7, migration 360).**
  - `stop`, `pause`, `resume` and `status` in a relay thread are control events. Pause refuses posts; stop allows only `relay_end`.
  - A gateway cron runs every 5 minutes. It sends one reminder DM per question open for 30 minutes (to its `only` list, else the linked connector). A relay question that expires unanswered becomes an `expired` event once.
- **Console and template (SR-8).** A Relays card on Connections (state, who, open questions, Open thread), the "Claude relay" agent template (trigger `relay`, posting allowed over MCP), and `/review/approval` links.

## Departures from the design

- The console rule for deciding an MCP approval widened from "only the connector" to "the connector or an org admin", so the console and Slack follow one rule (design §4).
- The relay-agent bundle moved from SR-4 to SR-6, because it needs SR-5's `relay` trigger.
- Relays are listed on Connections, not under Settings.
- A control word doesn't edit the relay header. The person who typed it is told privately, and the session at its next `wait`.
- Expiry events cover button questions only. A free-text question has no expiry; its reply is just the next reply.
- Reminders go to the connector's linked Slack account, or the question's `only` list. Nothing is sent when neither is known.

## Waiting on a person

- **Stage Slack app:** add the bot scope `groups:write` to the shared stage app on api.slack.com, then reinstall from Connections. That creates `#agentdesk-admins` and links the installer.
- **Live check after that:** an MCP approval appears as a card and is approved there; a Claude session told "use the agentdesk relay" posts a thread, a reply comes back through `wait`, and `stop` ends it.

## Not in this epic

SR4: a local `agentdesk wait` CLI a session runs in the background, and a `claude/channel` bridge with permission relay. Both need a per-connection event stream on top of `agent_relay_events`.
