# Epic: agentdesk-console-redesign (CR)

**The console works, but it reads as a settings app: a wide navy sidebar, a
three-step wizard to make an agent, and a builder split into six tabs with the
test chat on a seventh. Operators who live in Cloudflare's and Datadog's
dashboards expect a list they can filter, a gallery to start from, and a
builder where the configuration and a live test sit side by side. This epic
re-skins the console in a Cloudflare-style look (Inter, blue actions, orange
brand marks, neutral greys, light and dark) and re-lays the Agents area in the
Datadog agent-builder flow, without changing any API.**

The approved reference is the interactive prototype "agentdesk Agents
prototype" (claude.ai artifact `DA1e7mmueD9y1U5pVTVmCr`, rev 3), kept in the
repo at `docs/prototypes/agents-datadog-layout.html`. Where the prototype and
this doc set differ, this set wins and says why.

## Status

| Field | Value |
|-------|-------|
| Status | Proposed: CR0 (this spec) written |
| Cluster | **CR** (CR0–CR5) |
| Owner(s) | `apps/web-console-next` only |
| Builds on | `agentdesk-agent-bots` AD0–AD5 (the Agents area, builder, runs, versions, MCP access) |
| Changes | Console look and layout. No Worker, route, table or contract changes; any data a screen lacks is left out, not invented (see design §5) |
| Decisions locked | (1) One theme, light and dark, from the prototype's tokens; the Lato/navy/coral theme is retired. (2) Inter via `next/font`. (3) A 60px icon rail replaces the 240px sidebar on desktop; mobile keeps the drawer and bottom tabs. (4) The builder is one page: Configure, Runs, Versions, MCP access tabs, with the test pane beside Configure. (5) The brand stays agentdesk: no Cloudflare or Datadog names, logos or marks. |
| Gate | CR1 (theme) ships alone first; each later milestone is one PR, verified on stage, then merged. |
| Shipped as | |

## Read order

1. `design.md`: tokens, shell, each screen, what data feeds it, what is out of scope
2. `implementation-plan.md`: the milestones and what "done" means for each
3. `risks-and-open-questions.md`
4. `IMPLEMENTATION-STATUS.md`: what actually shipped

## Milestones at a glance

| Milestone | What it lands | Task |
|---|---|---|
| CR0 — the spec | this doc set, the prototype file | CR-1 |
| CR1 — theme | tokens, Inter, radii, weights, badges, buttons, light/dark toggle in the top bar | CR-2 |
| CR2 — shell | icon rail with tooltips, top bar with breadcrumbs, find, theme toggle, org switcher | CR-3 |
| CR3 — Agents list and new-agent gallery | header, tabs, summary row, facets, table with 7-day bars; blueprint gallery modal replacing the wizard | CR-4 |
| CR4 — builder | header with unpublished-change count, outline, collapsible sections, tool permission segments, Add tools drawer, side-by-side test pane, publish dialog with change list | CR-5 |
| CR5 — runs, versions, access | runs table and trace drawer, versions table with rollback, MCP access tab restyled | CR-6 |
