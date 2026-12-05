# agentdesk-console-redesign — implementation plan

Milestones land in order, one task and one pull request each, verified on
stage after merge before the next starts. Each PR runs `pnpm typecheck`,
`pnpm lint`, `pnpm test` and `next build` for the console.

## CR0 — the spec

This doc set, `tasks/CR-1…CR-6`, and the prototype at
`docs/prototypes/agents-datadog-layout.html`.

**Done when** the files are on `main`.

## CR1 — theme (CR-2)

Tokens of design §1 in `globals.css` and `tailwind.config.mjs` (`ask`,
`brand` colours); Inter in `app/layout.tsx`; radius, button height and
weight, badge radius; `agentColor` palette; the `.app-rail` scope removed;
a Light/Dark button in the top bar.

**Done when**
- every page renders in the new colours in light and dark, with no Lato and no navy rail
- contrast of the pairs in design §1 is at least 4.5:1 (a unit test computes it from the tokens)
- on stage the console shows the theme and the toggle switches it

## CR2 — shell (CR-3)

Icon rail, top bar with breadcrumbs and find, settings panel.

**Done when** nav tests pass for the rail's links and active state; on stage
every route keeps its navigation at desktop and phone widths.

## CR3 — Agents list and new-agent gallery (CR-4)

**Done when** facets, tabs and search filter the list (unit-tested pure
filter); New agent opens the gallery, a template creates a draft and opens
its builder; `/agents/new` still works as a link.

## CR4 — builder (CR-5)

**Done when** the Configure tab saves through the existing draft API, tool
modes save through the grants API, the test pane runs the playground, and
Publish shows the change list and publishes.

## CR5 — runs, versions, access (CR-6)

**Done when** a run opens its trace drawer from real steps, rollback works,
MCP access saves; `IMPLEMENTATION-STATUS.md` records the epic shipped.
