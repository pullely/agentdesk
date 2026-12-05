# agentdesk-console-redesign — design

## 1. Tokens (CR1)

The prototype's tokens become the console's CSS variables in
`src/styles/globals.css`, as HSL triples so every Tailwind class keeps working.

| Token | Light | Dark | Use |
|---|---|---|---|
| `--background` | #f2f2f2 | #1d1d1d | page ground |
| `--card`, `--popover` | #ffffff | #262626 | cards, top bar, headers, menus |
| `--foreground` | #313131 | #f2f2f2 | text |
| `--muted-foreground` | #595959 | #b3b3b3 | secondary text |
| `--muted`, `--secondary` | #f7f7f7 | #2b2b2b | table heads, soft fills |
| `--accent` | #ebebeb | #333333 | hover |
| `--border` | #d9d9d9 | #3d3d3d | lines |
| `--input` | #b3b3b3 | #5c5c5c | control edges |
| `--primary` / `--ring` | #0051c3 | #82b6ff | buttons, links, focus, active nav |
| `--primary-foreground` | #ffffff | #1d1d1d | text on primary |
| `--success` | #1e7e34 | #5ed27f | allow, live |
| `--ask` (new) | #6e44c8 | #b9a0f7 | ask first |
| `--warning` | #9a4d00 | #ffb35c | paused, unpublished |
| `--destructive` | #c0272d | #ff8a8a | errors, delete |
| `--brand` (new) | #f6821f | #f6821f | logo tile, active-rail marker only |

Every text/ground pair meets WCAG AA (4.5:1); measured in the prototype:
body 11.6:1 / 15.1:1, secondary 6.3:1 / 8.0:1, button label 7.1:1 / 8.1:1.

Type: Inter 400/500/600 (`next/font/google`, variable `--font-inter`), 14px
base; headings 600, page titles 24px; JetBrains Mono stays for ids and tool
names. Radius: `--radius` 0.375rem (6px); cards 8px; badges 4px. Buttons
32px tall, weight 500. Agent marks keep `agentColor()` with a new palette
(#B34E00, #1E7E34, #6E44C8, #0051C3, #9A3B00, #00708A), each AA with white.

The `.app-rail` scope is removed: the rail uses the card surface, an orange
3px marker on the active item and a blue-tinted fill.

Light and dark: `next-themes` stays (`attribute="class"`). A Light/Dark
button sits in the top bar; the account menus keep theirs.

## 2. Shell (CR2)

| Area | Desktop | Mobile (<768px) |
|---|---|---|
| Rail | 60px, logo tile, Agents, Runs, Connections, Settings; Help and the account avatar at the foot; labels as tooltips | hidden; drawer + bottom tabs as today |
| Top bar | 48px, card surface: breadcrumbs (`breadcrumbs.ts`), Find (opens the command palette, ⌘K), Light/Dark, org switcher | hamburger, scope, account menu |
| Settings | the rail's Settings opens the existing `/settings` surface, whose secondary nav renders as a 220px panel beside the content | unchanged |

## 3. Agents list (CR3)

Header (title, one-line description, Import disabled with a tooltip, New
agent), tabs All / Created by me / Drafts with counts, a summary row, a facet
column (Status, Answers, Owner, each with counts and Clear), and a table:
Agent (mark, name, description), Status, Answers, Tools, Runs · 7d (bars),
Last run, Owner. Row click opens the builder. Search filters name,
description and tool ids client-side. Below 780px facets fold behind a
Filters button.

## 4. New agent (CR3)

`/agents/new` becomes a modal over the list: categories left (All, On-call
and incidents, Support, Knowledge, Engineering), a "Describe it" box, a
Start from scratch card and a card per template from `listTemplates`.
Picking one calls `createAgent` with the template's name and no channel, then
opens the builder; the channel is chosen in the builder's "Where it answers"
section. The describe box prefills the new agent's description and starts
from the blank template (no model call in this epic).

## 5. Builder (CR4–CR5)

Header: back, mark, inline name, status badge, live version, "N unpublished
changes", Save draft, Publish. Tabs: Configure, Runs (count), Versions, MCP
access.

Configure is two columns (form | 420px test pane; one column under 1000px
with a Test button opening the pane as a sheet). The form has a sticky
outline of sections with a done mark, and collapsible sections: Details
(name, colour, description), Instructions (textarea, character count,
variables hint), Model (cards from the model keys), Tools (rows with
Allow / Ask first / Off segments; Add tools opens a drawer listing built-in
and connector tools by integration), Where it answers (the four triggers and
channel), Conversation starters. The test pane is today's playground
restyled: tool steps as expandable rows, ask-first steps as an approval card.

Publish opens a dialog listing the draft's changes (diff of draft vs
published config from the existing versions API), the trigger, grant counts
and model, and a version note.

Runs: table (status, run id, asked by, where, tools, duration, tokens,
when); a row opens a drawer with summary figures, the step waterfall from the
run's steps, the conversation and the policy decision per tool call.
Versions: table with Roll back. MCP access: today's tab in the new section
style, delete in a danger section.

**Data rule.** Screens show only what the API returns. The prototype's
summary figures "Waiting for approval" and "Failed runs" and the "Rewrite
with AI" box have no endpoint today; they are left out until one exists
(risks §2). Sample values never ship.

## 6. Out of scope

New endpoints, the AI rewrite and describe-to-draft model calls, agent
import, the org-wide Runs page beyond linking to the existing one, and
changes to Settings pages other than the shared tokens.
