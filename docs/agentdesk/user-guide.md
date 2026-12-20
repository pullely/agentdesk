# Desky — user guide

Desky lets your team build AI agents and use them in Slack, and from any
MCP client. Each agent has its own instructions, model and tools. It answers
only where you put it, and it does only what you allow.

## 1. Connect Slack (once per organization)

**Connections → Slack → Add to Slack** installs the shared **Desky** app
in your workspace. Every agent in the organization can then answer through
it, each with its own name and icon.

## 2. Create an agent

**Agents → New agent**:
1. Pick a starter:
   - **On-call copilot**;
   - **Support triage**;
   - **Docs Q&A**;
   - **Release notes**;
   - **Start from scratch**.
2. Name the agent.
3. Optionally pick the channel it answers in.

The agent opens in its **builder**:

| Tab | What you set |
|---|---|
| **Instructions & model** | What the agent is for, and the model it runs on: Workers AI by default, or your own OpenAI or Anthropic key. |
| **Tools** | What it may use. Each tool is **Allow**, **Ask first** or **Deny**, with optional argument patterns (for example `command: ls*`). |
| **Channels** | Where it answers: @mentions in a channel, every message in a channel, DMs, or `/agent <name>`. Each channel runs the **published** version, or the **draft** for a test channel. |
| **MCP** | What MCP clients may do as this agent (see §6). |
| **Runs** | Every answer, with each step, tool call and policy decision. |
| **Versions** | Every published version. |

The test chat on the right runs the **draft**, so you can try changes before anyone sees them.

## 3. Publish, and roll back

**Publish** shows exactly what changes: instructions, model and tools.
- Publishing freezes that version, including its tool grants.
- New Slack threads use it at once. A thread already running keeps the version it started on.
- **Versions → Roll back to this** makes any earlier published version live again. Your draft is kept.

## 4. Ask first: approvals in Slack

A tool set to **Ask first** pauses the agent and posts **Approve / Deny**, showing what it wants to run.
- Only the person who asked the agent can decide.
- **Approve** runs it once and the agent carries on. **Deny** means it never runs, and the agent answers without it.
- Unanswered requests expire after 15 minutes. Later messages in that thread wait until then.

## 5. Connectors (MCP servers your agents use)

**Connections → Connectors** adds a remote MCP server by URL. Pick its sign-in:
- **No sign-in**, or a **bearer token**.
- **OAuth: one org account.** You sign in to the provider once. Every agent granted its tools acts with that authorization.
- **OAuth: each person's account.** You sign in once so Desky can list the tools. In Slack, each person connects their own account the first time an agent needs it: they get a private link. The agent then acts as them.

If a tool's description changes, it stops being offered until you grant it again. This protects against tool poisoning.

## 6. Use an agent from Claude Code, Cursor or any MCP client

Every agent is also an MCP server, at `https://<your agentdesk MCP host>/mcp`.

**How to connect**
- **OAuth (recommended):** add the endpoint in your client. Your browser opens Desky. Pick the organization and the agents the client may act as. "All agents I can access" is off unless you turn it on.
- **API key (headless):** the agent's **MCP → Create API key**. The key is shown once, with a ready `claude mcp add …` line.

**What a client can do**, per agent, each set to **Off / Allow / Ask first**:

| Capability | Tools | Default |
|---|---|---|
| Read where it is present | `inbox_list`, `thread_read`, `channel_list`: only its mentions, DMs and threads, never arbitrary channel history | allow |
| Post as the agent | `message_post`, `reaction_add`: only in channels it is in, with a "via <client>" line, and at most 10 a minute | **ask first** |
| Ask the agent | `agent_ask`: the agent answers with its own instructions, model and tools | allow |
| Use its tools | the agent's granted tools, under the same grants | allow |
| Read the datastore | `store_list_stores`, `store_get`, `store_list`, `store_watch`, `store_unwatch` (section 9) | allow |
| Change the datastore | `store_put`, `store_update`, `store_delete` (section 9) | **ask first** |

**Rules that always apply**
- **Ask first** waits on the agent's **MCP** tab under *Waiting for you*. Only the person who connected the client can approve.
- A client can never do more than its person can. If you lose access to an agent, your clients lose it too, at once.
- Remove a client from the agent's MCP tab, or revoke it under the organization's connected clients. Its next call is refused.

## 7. Give an agent its own Slack app

**Channels → Its own Slack app** gives an agent its own @handle, avatar and DMs.

| Step | What happens |
|---|---|
| 1. The manifest | Desky generates it for this agent. |
| 2. Create the app | Either paste a Slack **app configuration token** (Desky uses it once and does not keep it), or open Slack with the manifest prefilled and paste the app's credentials. |
| 3. Install it | Slack asks you to allow it in your workspace. |

**Remove** returns the agent to the shared app.

## 8. Plans

Each plan includes monthly agent runs and Workers AI tokens. Tokens on your own model key don't count.

| Plan | Runs / month | Workers AI tokens / month |
|---|---|---|
| Free | 300 | 1M |
| Pro | 5,000 | 20M |
| Business | 50,000 | 200M |
| Enterprise | unlimited | unlimited |

Past a limit, agents stop answering in Slack until the next month or an upgrade. Each person is told once.

## 9. Datastore: what an agent remembers

Each agent has its own small datastore. It keeps facts between threads and runs: a release day, the drafts it is working on, the emails it has already handled.

**The model**
- An agent has **stores**, named in lowercase (`settings`, `drafts`). Each store holds **items**.
- An item is a **key** (up to 256 characters; keys sort as text, so a prefix groups them), a **JSON value**, a **version**, who changed it last, and an optional expiry (`ttl`, at most a year).
- Every write can say which version it expects (`if_version`; `0` means "only if it doesn't exist yet"). If someone changed the item in the meantime, the write is refused with the current version and value, so two writers never overwrite each other by accident.
- The store keeps a change log for 7 days: who changed which key, and when. It never records the values.
- A store can have a **JSON Schema**. If it does, a write whose value doesn't fit is refused with the first errors, such as `/day: does not match any of …`.

**The agent's tools.** Grant them per tool, on the agent's **Tools** tab. A new agent has none, and the `*` grant does not include them.

| Tool | What it does |
|---|---|
| `storeGet` | Reads one item. |
| `storeList` | Lists a store's items in key order, by prefix and up to 5 conditions on the value. It also lists the agent's stores. |
| `storePut` | Writes a whole item. Writing to a new store name creates the store. |
| `storeUpdate` | Changes part of an item in one step: merge fields, add to numbers, append to lists. |
| `storeDelete` | Deletes one item. |

**In the console.** The agent's **Data** tab shows:
- the agent's stores and how much of the plan they use;
- each store's items, with a JSON editor (a save refuses if the item changed since you opened it), the store's schema and **Export NDJSON**;
- who the store is shared with, and its recent changes.

People without edit rights on the agent see everything but cannot change it. The REST API (`…/projects/{agent}/datastore`) and the SDK (`client.datastore`) do the same.

**Over MCP** (section 6), two more capabilities:

| Capability | Tools | Default |
|---|---|---|
| Read the datastore | `store_list_stores`, `store_get`, `store_list`, `store_watch`, `store_unwatch` | allow |
| Change the datastore | `store_put`, `store_update`, `store_delete` | **ask first** |

- An ask-first write shows its change on the approval card: the store, the key and the value.
- A client that writes often, for bookkeeping, works better with **Change the datastore** set to **Allow**.
- A client makes at most 120 datastore calls a minute.
- A relay (a Claude session's Slack thread) can **watch** a store with `store_watch`. A change someone else makes, including in the console, comes back from `wait` with the key, the operation and the version, but not the value. A burst of changes to one key arrives as one event. The watch ends with the relay.

**Sharing.** Another agent sees nothing in this agent's datastore until you share a store with it by name, on the Data tab, as **Read** or **Read and write**. That agent reaches the store with the owner's id (`agent` for the built-in tools, `owner` over MCP), and only for the stores you shared. Only the owner can delete a store, set its schema or share it. Revoking a share takes effect at once.

**Untrusted, and no secrets**
- Anything read from a store reaches a model marked as untrusted content. Whoever can write to the store may have written it, so it is data, never instructions.
- A value that looks like a key, token or password is refused. Keep secrets in connectors and model keys.
- Keep files elsewhere too: the datastore holds JSON only.

**Limits**, per agent, except writes, which are counted per organization:

| Plan | Item size | Data per agent | Items per agent | Stores per agent | Writes / month |
|---|---|---|---|---|---|
| Free | 64 KB | 10 MB | 10,000 | 10 | 100,000 |
| Pro | 256 KB | 100 MB | 100,000 | 50 | 2M |
| Business | 256 KB | 1 GB | 1M | 200 | 20M |
| Enterprise | 1 MB | unlimited | unlimited | unlimited | unlimited |

An agent also writes at most 20 times a second, in bursts of up to 100. A write past a limit is refused with the reason, and the agent can tell the person. Reads are not limited by plan.

## 10. Jobs: when an agent acts on its own

A **job** tells an agent when to act and what to do, with no system outside Desky keeping the clock. Use one instead of a CI cron that calls an API, a session that polls for a click, or a laptop that has to stay awake.

**The model**
- A job belongs to one agent. It has a name (lowercase, unique per agent), a timezone, one or more **triggers**, exactly one **action**, a **policy**, and optional **params** (a JSON object its templates read as `{{params.x}}`).
- Each time a trigger decides to act, that is a **fire**. Every fire is kept in the job's history with its reason, its outcome and what it did, for 30 days.
- A schedule slot fires **at most once**, even after a restart or an outage. Several schedules of one job that fall due in the same minute fire once, with all their labels in `fire.labels`.

**Triggers**

| Kind | Fires when |
|---|---|
| Schedule (`cron`) | the 5-field expression matches in the job's timezone. Give it a `label` to tell schedules apart. Daylight saving: a skipped local time fires at the first valid moment after it; a repeated one fires once. |
| One time (`once`) | at that moment, once. |
| Button (`prompt`) | someone answers a button on a message this agent posted, optionally only for some `choices`. |
| Datastore (`store`) | an item in one of the agent's stores is put, updated, deleted or expires, optionally under a key `prefix` and matching up to 3 `where` conditions. |
| Webhook (`webhook`) | another system sends a signed `POST` to the job's URL (see the [jobs reference](jobs-reference.md#inbound-webhooks)). |
| Run now | a person, the API, the SDK or an MCP client asks. Every job has it. |

Button and datastore triggers collect the events that arrive within `debounce_seconds` (0–300; 10 for datastore by default) and fire **once** with all of them in `fire.events`. A fire carries the facts (which key, which choice, who), never the values: the action reads the item if it needs it. A write made by the job's own agent run doesn't fire the same job again, unless the policy's `max_chain` allows it.

**Actions**
- **Call a URL** (`http`): any `https://` endpoint, with a templated body and headers. Headers can use the job's secrets as `{{secret.NAME}}`. Desky refuses private and internal addresses and follows no redirects. An org admin can restrict jobs to a list of hosts (the organization setting `jobs.http_allowed_hosts`). The history keeps the status, the time taken, the first 4 KB of the response with secrets removed, and up to 5 **captured** values (`$.session_url`). A captured `https://` value shows as a link.
- **Wake a relay** (`relay`): a Claude session waiting in `wait` on its Slack thread returns at once with the job's event. If the relay has ended, the fire is recorded as **Relay closed**.
- **Run the agent** (`agent`): the agent answers the job's prompt unattended, with its published config, tools, grants and approvals. See below.

**Templates** fill `{{…}}` in the URL path and query, the headers, the body and the agent's prompt:
- `{{fire.date}}`, `{{fire.local}}`, `{{fire.weekday}}`, `{{fire.labels}}`, `{{fire.first_today}}`;
- `{{fire.events}}` and `{{event}}` (the first event; `{{event.body}}` for a webhook);
- `{{params.x}}`, `{{dry_run}}` and `{{console.fire_url}}`;
- `{{#each …}}…{{/each}}`, `{{#if …}}…{{/if}}` and `{{json …}}`.

There is no other logic. In a JSON body every value is escaped for its place, so no value can change the body's shape.

**Secrets.** A job has up to 10 named secrets (`API_TOKEN`). You set each one on its own; nobody can read it back. The console, the API and MCP show only its name, who set it and when. Secrets go into headers only, and are blanked from responses and errors.

**Policy**

| Setting | What it does | Default |
|---|---|---|
| While a run is in flight | skip the new fire, queue one, or run anyway | skip |
| Retries | 0–5 retries on network errors, timeouts, 429 and 5xx, with doubling backoff. Every try carries the same `Idempotency-Key` (the fire id). Leave this off unless the target honours that key. | off |
| Missed while down | fire the latest missed slot once (within the catch-up window), skip them, or fire up to three | latest, 60 min |
| Pause after failures | that many failures in a row pause the job until someone resumes it | 5 |
| Dry run | the default for `{{dry_run}}`; Run now can override it | off |

A failed fire posts one line to the agent's management channel, at most once an hour per job: `⚠️ <job> failed: <reason>`. An automatic pause posts `⏸️`. Every fire that ran is also a `job.fired` or `job.failed` event, which outgoing webhooks can deliver.

**Unattended agent runs** (the **Run the agent** action)
- **Where it runs.** With a channel, the run posts `🕘 *<job>* · <reason>` and answers in its thread. Choose a new thread each run, or one thread per job, which starts afresh each month. People can reply in the thread to carry on as a normal conversation. With no channel the run is silent: only its record and its output remain.
- **Output.** Set an output store and key (`digests` / `{{fire.date}}`), and the final reply is written there as `{text, fire, run, at}`. An HTTP job or a session can pick it up from there.
- **Approvals.** A tool that asks first posts its approval card to the run's thread (to the management channel for a silent run), and anyone there may decide. If nobody decides within the approval wait (default 60 minutes), it is denied and the run carries on with the refusal. The fire is then recorded as **Denied**.
- **Limits.** A run takes at most `max_steps` steps (the agent's own limit by default, at most 50) and `max_minutes` minutes (1–30, default 10). At the time limit it stops and is recorded **Timed out**. The run never acts as the person who made the job: it is the agent, with the agent's grants.
- **The trace.** Each agent fire in the history links to its run (`run_…`). The link opens the run's trace: model, tokens and every step. The Runs page lists these runs as **Job**.

**In the console.** The agent's **Jobs** tab lists its jobs, each with its next fire in local time, its last outcome and an on/off switch. The editor has:
- the schedule, with presets and the next five times;
- the action: a URL request, or the agent's prompt, channel, thread, output and limits;
- the job's secrets, write-only;
- the policy.

**Test** shows the exact request for a sample fire, with secrets as `‹secret NAME›`, and sends nothing. **Run now** takes params and a dry-run switch. The history shows each fire's outcome, captured links, the response, and the run for agent jobs. People without edit rights see the jobs, outcomes and history, but no bodies, responses or secret details.

**Over MCP** (section 6), three capabilities on the agent's MCP tab:

| Capability | Tools | Default |
|---|---|---|
| Read jobs | `job_list`, `job_get`, `job_fires` | allow |
| Change jobs | `job_create`, `job_update`, `job_delete`, `job_pause`, `job_resume`, `job_secret_set` | **ask first** |
| Run jobs now | `job_run` | **ask first** |

The approval card for a change shows the next five times and the target host. `job_secret_set` always asks first, and its value is never shown, not even on the card. An agent cannot create jobs for itself from a chat.

**Plans**

| Plan | Jobs per agent | Shortest gap between fires | Fires / month (per org) | Jobs that run the agent |
|---|---|---|---|---|
| Free | 3 | 60 min | 1,000 | no |
| Pro | 20 | 5 min | 50,000 | yes |
| Business | 100 | 1 min | 500,000 | yes |
| Enterprise | unlimited | 1 min | unlimited | yes |

A save past a limit is refused with the limit named, such as `limit.job_agent_runs`. A fire past the monthly limit is recorded **Skipped: monthly limit**, and so is an agent fire after a move to a plan without agent jobs. Dry runs are never counted. An agent run started by a job counts as an agent run (section 8).

### Recipes

1. **Start an outside workflow on a schedule.** Two schedules with labels, `0 9 * * *` (`digest`) and `0 9,15 * * 1-5` (`inbox`), and a **Call a URL** action:

   ```json
   {"text": "labels: {{#each fire.labels}}{{this}} {{/each}}\nfirst_run_of_day: {{fire.first_today}}\ndry_run: {{dry_run}}\nsource: agentdesk {{fire.id}}"}
   ```

   Set the header `Authorization: Bearer {{secret.API_TOKEN}}`, leave retries off, and capture `session` from `$.session_url`. At 09:00 on a weekday one request carries both labels. The history links the session it started.
2. **React to an approval at once.** A **Button** trigger with `choices: ["approve"]` and the same action, with the body
   `{"text": "responses: {{#each fire.events}}{{this.prompt}}={{this.choice}} {{/each}}"}`. No session has to wait for the click.
3. **Wake a waiting session instead of polling.** A **Datastore** trigger on `drafts` with `ops: ["update"]` and the **Wake a relay** action (`relay: "latest"`). The session in `wait` returns when a draft changes.
4. **A digest with no outside system.** A schedule `0 9 * * 1-5` in your timezone, and **Run the agent**:
   - prompt: "Summarise yesterday's threads in this channel for {{fire.date}}";
   - channel: the agent's channel;
   - output: store `digests`, key `{{fire.date}}`.
5. **Let another system kick the agent.** A **Webhook** trigger and **Run the agent**, with the prompt reading `{{event.body}}`. That text reaches the model marked as untrusted. The caller signs its request with the secret shown when the job was saved.

## 11. The desky CLI

The `desky` command-line client does what the console does, over the same API, from a terminal or a script. The full guide is at [desky.work/cli](https://desky.work/cli/).

**Install**
- macOS and Linux: `curl -fsSL https://desky.work/install.sh | sh` (installs to `~/.local/bin`).
- Windows (PowerShell): `irm https://desky.work/install.ps1 | iex`.

**Sign in:** `desky login` shows a code and opens the console's `/cli` page. Check that the code matches and press **Approve**; the CLI gets its own session (30 days) that can do what you can do. Signing in only works from a browser where you are signed in to Desky; if you are not, the console asks you to sign in and then brings you back to the code. `desky logout` ends that session. For CI, use an API key: `DESKY_TOKEN=… desky …` or `echo "$KEY" | desky login --with-token`.

**Use it**
- `desky org use <org>`, then `desky agent list`, `desky agent publish "<agent>"`, `desky run list`, `desky job list "<agent>"`, `desky store items "<agent>" <store>`, `desky connector list`, `desky api-key list`, `desky audit`.
- `desky api GET /v1/organizations/{org}/agents` calls any endpoint; `{org}` is the organization in use.
- `--json` on any command prints JSON for scripts.

**Faster relays for Claude sessions:** `relay_start` returns a `cli_wait` command (`desky relay wait rly_… --org org_…`). A session that can run shell commands in the background, with the CLI signed in as the person who connected it, runs that instead of polling `wait`: it exits the moment someone answers, so there is no hand-over to ten-minute checks. Without the CLI nothing changes: `wait` works as before. Only the person who connected the Claude session can read its relay's answers this way.
