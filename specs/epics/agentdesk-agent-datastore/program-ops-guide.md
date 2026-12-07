# Moving program-ops' bookkeeping to the datastore

This guide is for sourceplane/program-ops. Today program-ops keeps its bookkeeping as `[ops]` notes in a CRM, such as `[ops] draft int-229-ack-1 v1 slack=C…/ts prompt=mpr_…`, and parses them back on the next run. This guide moves that state into the datastore of the agent program-ops acts as. **The change itself is made in sourceplane/program-ops, not in agentdesk.** Nothing here changes agentdesk.

Why move:
- An item has a version, so two runs can't both act on the same draft.
- A read is one call by key, with no parsing of note text.
- Old entries expire by themselves.
- People can see and fix the state on the agent's **Data** tab.

## 1. Set up the agent (once, in the console)

1. Pick the agent program-ops connects as over MCP (its API key or OAuth client).
2. On its **MCP** tab, set **Read the datastore** to **Allow** and **Change the datastore** to **Allow**. Bookkeeping writes several items each run, and an approval card for every write would stall it.
3. On its **Data** tab, create three stores: `drafts`, `processed_mail` and `settings`. Writing to a new name creates the store too, but creating them here lets you set a schema first.
4. Optionally, give `drafts` a schema so a malformed draft is refused, not stored:

```json
{
  "type": "object",
  "required": ["thread", "n", "status"],
  "properties": {
    "thread": { "type": "string" },
    "n": { "type": "integer", "minimum": 1 },
    "status": { "enum": ["drafted", "asked", "approved", "sent", "dropped"] },
    "slack": { "type": "object", "properties": { "channel": { "type": "string" }, "ts": { "type": "string" } } },
    "prompt": { "type": "string" },
    "subject": { "type": "string" }
  }
}
```

## 2. The stores

| Store | Key | Value | Expiry |
|---|---|---|---|
| `drafts` | `draft:<thread>:<n>`, e.g. `draft:int-229:1` | `{thread, n, status, slack: {channel, ts}, prompt, subject}` | none: a draft is deleted or marked `sent` or `dropped` |
| `processed_mail` | the message id, e.g. `msg:<id>` | `{at, outcome}` | `ttl_seconds: 7776000` (90 days) |
| `settings` | `last_digest_date` | `"2026-12-07"` | none |

The key `draft:<thread>:<n>` sorts the drafts of one thread together. `store_list {store: "drafts", prefix: "draft:int-229:"}` returns them in order.

Values are data the next run reads as untrusted content. Never put a token or a Slack or CRM secret in them: a value that looks like one is refused.

## 3. Compare-and-set at each step

Every step that changes state says which version it expects. A refusal means another run got there first: read the item again and decide, never overwrite.

- **Pick up an email.** `store_put {store: "processed_mail", key: "msg:<id>", value: {at, outcome: "picked"}, if_version: 0, ttl_seconds: 7776000}`.
  - `if_version: 0` means "only if it isn't there yet". A `version_conflict` means another run already took this email; skip it.
- **Write a draft.** `store_put {store: "drafts", key: "draft:<thread>:<n>", value: {…, status: "drafted"}, if_version: 0}`.
- **Ask in Slack.** After posting the question, update the draft with the version you read:
  - `store_update {store: "drafts", key: …, merge: {status: "asked", slack: {channel, ts}, prompt: "mpr_…"}, if_version: <v>}`.
  - A conflict means the draft changed underneath you. Read it again with `store_get`, and don't ask twice.
- **Act on the answer.** Use the same pattern: `store_update … merge: {status: "approved"} if_version: <v>`, send, then `merge: {status: "sent"} if_version: <v+1>`.
- **The digest.**
  1. `store_get {store: "settings", key: "last_digest_date"}`.
  2. If it is today, skip.
  3. Otherwise `store_put … value: "<today>", if_version: <v>` (or `0` the first time), then send the digest. Only the run whose put succeeds sends it.

Instead of polling, a run that waits on a person can keep a relay open and `store_watch` the `drafts` store. A change someone makes on the Data tab then comes back from `wait`.

## 4. A one-off import of the existing notes

Run this once, from program-ops, before switching its reads over:

1. List the CRM's `[ops]` notes the way program-ops reads them today.
2. Parse each note into the shapes above:
   - `draft <thread>-<label>-<n> v<k> slack=<channel>/<ts> prompt=<mpr>` becomes a `drafts` item with key `draft:<thread>:<n>`;
   - processed-mail notes become `processed_mail` items. Give each the TTL left of its 90 days; skip a note older than that;
   - the last digest note becomes `settings/last_digest_date`.
3. Write each item with `if_version: 0`. Running the import again then changes nothing: every item already exists, so each write answers `version_conflict`.
4. Check the counts on the **Data** tab against the notes. **Export NDJSON** keeps a copy.
5. Switch program-ops' reads and writes to the store tools.
6. Stop writing `[ops]` notes. Leave the old ones in place until a few runs have gone through cleanly, then remove them in the CRM.

A Free plan agent holds 10,000 items and 10 MB, and its organization makes 100,000 writes a month (see the user guide, section 9). A bookkeeping program uses a few writes per email.
