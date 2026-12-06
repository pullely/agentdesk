# agentdesk-agent-datastore — risks and open questions

| # | Risk | Mitigation |
|---|---|---|
| 1 | **DO cost and limits.** Each request to a DO is billed, and SQLite storage is billed per GB-month and per row read and written. One DO handles roughly 1,000 simple requests a second, and holds at most 10 GB. A busy agent could hit the throughput ceiling; an idle store still costs storage. | Per-agent limits by plan (design §6) keep storage far under 10 GB. The DO's own write rate (burst 100, 20/s) and 120 MCP calls a minute per client keep it far under throughput. Reads and writes are metered, so cost per org is visible before it surprises. A list scans at most 1,000 rows, so one call cannot read the whole store. |
| 2 | **D1 and the DO drift apart.** The catalog says a store exists while the DO has no items, or a delete stops halfway. | D1 owns existence, schema and shares; the DO owns items. Limits use the DO's counters only. Create and delete are ordered and idempotent, and the DO's alarm finishes a half-done delete (design §11). The usage summary may be a minute behind, and the console labels it "about". |
| 3 | **Schema or share changes race a write.** A write lands between a share being revoked and the next call. | Every call reads the catalog first, so a revoke applies from the next call. A schema change carries `schema_version`, and the DO reloads it before writing. One in-flight write may complete under the old rule; that is accepted. |
| 4 | **Prompt injection through stored values.** A person, a relay or another agent writes instructions into a value; the agent reads it later and obeys. | Every value given to a model is wrapped with `untrusted()`, whoever wrote it (design §12). MCP writes ask first by default. Sharing is per named agent, and write shares are explicit. `updated_by` shows who wrote what, and the change log keeps 7 days. |
| 5 | **Quota abuse.** A runaway loop or a hostile client fills a store or burns writes. | Item, store, item-count and byte limits per agent; a monthly write limit per org; rate limits in the DO and per MCP client. `quota_exceeded` names the limit. An admin can set `store.write` to off for one agent at once. |
| 6 | **Secrets end up in stores.** Someone saves an API key as a value. | The secret check refuses common credential shapes, with a pointer to the vault. It is a seatbelt. The user guide says stores are not for secrets. Audit events never include values. |
| 7 | **Ask-first writes are too slow for bookkeeping.** program-ops writes several items per run; a card per write would stall it. | The MCP tab says to set `store.write` to allow for bookkeeping agents. The program-ops guide (DS-11) includes that step. |
| 8 | **Filters on large stores are slow.** `json_extract` without an index scans. | The 1,000-row scan cap returns a cursor. Prefix keys are the fast path, and the docs say to design keys for it. Indexes are out of scope. |
| 9 | **A share outlives the reason for it.** | Shares are listed on the owner's Data tab, audited, and removed when either agent is archived. |
| 10 | **The relay-events table rebuild (DS-10) loses rows.** | The migration copies every row and its test counts them, as migration 340 did for `slack_bindings`. |

## Open questions (with the default taken)

- **Should draft and published versions have separate datastores?** Default: no. An agent has one memory; the draft and the published bot both see it. A store named `draft_…` is the workaround if someone needs one.
- **Should `store.write` default to allow for connections made with the relay bundle (SR-6)?** Default: no. The bundle grants `slack.post` only; an admin turns on store writes.
- **Billing for storage.** Default: not billed in this epic. Storage is shown and capped; billing waits until usage shows it matters.
- **Value history.** Default: the change log keeps who, when and the version for 7 days, not old values. Restoring an old value is out of scope.
- **Cross-org sharing.** Default: never in this epic.
