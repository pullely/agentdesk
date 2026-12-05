# agentdesk-console-redesign (CR) — Implementation status

As-built ≠ intent. This file records what actually shipped.

| Milestone | State | PR |
|---|---|---|
| CR0 — the spec | ✅ Merged 2026-12-05 | pullely/agentdesk#39 |
| CR1 — theme | ✅ Live on stage and prod 2026-12-05: the stage console renders Inter on #f2f2f2 (light) and #1d1d1d (dark); prod serves the same tokens | pullely/agentdesk#40 |
| CR2 — shell | ✅ Live on stage and prod 2026-12-05: both serve the 60px rail and the breadcrumb top bar | pullely/agentdesk#41 |
| CR3 — Agents list and gallery | ✅ Live on stage and prod 2026-12-05: both serve the list, the gallery and the self-hosted Inter (builds no longer fetch Google Fonts) | pullely/agentdesk#42 |
| CR4 — builder | ✅ Merged 2026-12-05. Left out, as the API has no field for them: a version note, a colour and conversation starters | pullely/agentdesk#43 |
| CR5 — runs, versions, access | In review. The runs list has no asker, messages or steps, so the table shows none; the drawer loads the steps | |
