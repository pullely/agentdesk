# Epic: agentdesk-slack-relay (SR)

**A Claude session that is told "use the agentdesk relay" reports its
progress and asks its questions in Slack, as an agentdesk agent, in one
thread of its own. It waits for the answer, for minutes or for days, without
keeping a turn open: it long-polls for ten minutes, then schedules a check
every ten minutes until someone answers. Nothing it does goes beyond what an
org admin approved, and admins approve from a private management channel in
Slack, or from the console.**

Today a session can already post as an agent and ask with buttons over MCP
(`agentdesk-agent-bots` AD6–AD7). What it cannot do is hold a conversation
(typed replies are not answers), keep its messages together, wait longer
than one 25 s call without a person nudging it, or get a new agent made for
the job without someone opening the console.

## Status

| Field | Value |
|-------|-------|
| Status | Shipped 2026-12-06 (SR0–SR3); live Slack check waits on the stage app's `groups:write` scope |
| Cluster | **SR** (SR0–SR3; SR4 is out of this epic, see design §8) |
| Owner(s) | `apps/agent-mcp-worker`, `apps/slack-gateway-worker`, `packages/db`, `apps/web-console-next` |
| Builds on | `agentdesk-agent-bots` AD5 (MCP access), AD6 (building over MCP), AD7 (questions with buttons) |
| Decisions locked | (1) A new epic, not more of EP-4. (2) Only a **linked agentdesk admin** (or the person who connected the client) approves from Slack; being in the channel is not enough. (3) Creating an agent over MCP **asks first** unless the connection is granted "create without asking". (4) Publishing stays in the console; Slack never publishes. (5) Relay is opt-in per session: without the relay prompt or the words, a session never posts. (6) Waiting is polling plus self-scheduled checks; push (channels, a local CLI) is not in this epic. |
| Gate | Each milestone is one or more PRs, each verified on stage after merge, before the next starts. |
| Shipped as | pullely/agentdesk#58–#65 (see IMPLEMENTATION-STATUS) |

## Read order

1. `design.md`: the management channel, Slack approvals, relays, waiting, what stays out
2. `implementation-plan.md`: milestones, tasks, what "done" means
3. `risks-and-open-questions.md`
4. `IMPLEMENTATION-STATUS.md`: what actually shipped

## Milestones at a glance

| Milestone | What it lands | Tasks |
|---|---|---|
| SR0 — the spec | this doc set and the task contracts | SR-1 |
| SR1 — management channel and Slack approvals | Slack account links, the private `#agentdesk-admins` channel made at onboarding, approval cards with Approve / Deny / Review, agent creation over MCP asks first | SR-2, SR-3, SR-4 |
| SR2 — the relay | relay threads, `relay_*` tools, typed replies as answers, `wait` with the ten-minute hand-over, the `relay` MCP prompt, choosing or creating the relay agent | SR-5, SR-6 |
| SR3 — polish and safety | stop / pause / resume in the thread, reminders and "no answer", the Relays list and relay template in the console, the status written up | SR-7, SR-8 |
