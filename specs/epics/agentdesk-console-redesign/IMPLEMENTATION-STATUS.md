# agentdesk-console-redesign (CR) — Implementation status

As-built ≠ intent. This file records what actually shipped.

| Milestone | State | PR |
|---|---|---|
| CR0 — the spec | ✅ Merged 2026-12-05 | pullely/agentdesk#39 |
| CR1 — theme | ✅ Live on stage and prod 2026-12-05: the stage console renders Inter on #f2f2f2 (light) and #1d1d1d (dark); prod serves the same tokens | pullely/agentdesk#40 |
| CR2 — shell | ✅ Live on stage and prod 2026-12-05: both serve the 60px rail and the breadcrumb top bar | pullely/agentdesk#41 |
| CR3 — Agents list and gallery | ✅ Live on stage and prod 2026-12-05: both serve the list, the gallery and the self-hosted Inter (builds no longer fetch Google Fonts) | pullely/agentdesk#42 |
| CR4 — builder | ✅ Live on stage and prod 2026-12-05. Left out, as the API has no field for them: a version note, a colour and conversation starters | pullely/agentdesk#43 |
| CR5 — runs, versions, access | ✅ Live on stage and prod 2026-12-05. The runs list has no asker, messages or steps, so the table shows none; the drawer loads the steps | pullely/agentdesk#45 |
| CR7 — builder layout (follow-up) | Full-width desktop builder: Configure as sub-tabs (no done marks), a summary column (Slack preview, at a glance, latest runs), the test pane behind a floating button (or T) that docks in its place. A native phone layout: grouped rows, sheets, pill tabs, Test / Save / Publish above the tab bar, and the breadcrumb names the agent. The Projects pages redirect to the Agents list, which is now each org's home | pullely/agentdesk#50 |

**Epic shipped 2026-12-05.** Every milestone is merged, and its deploy run passed on `main`. Stage and prod both serve the shell, the list, the builder and the runs drawer.

Follow-ups not done in this epic:
- Things the API has no field for, left out under the data rule: an asker and messages per run, a version note, an agent colour, conversation starters, and the prototype's "Waiting for approval" and "Failed runs" figures.
