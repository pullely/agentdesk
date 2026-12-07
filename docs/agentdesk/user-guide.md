# agentdesk — user guide

agentdesk lets your team build AI agents and use them in Slack, and from any
MCP client. Each agent has its own instructions, model and tools. It answers
only where you put it, and it does only what you allow.

## 1. Connect Slack (once per organization)

**Connections → Slack → Add to Slack** installs the shared **agentdesk** app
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
- **OAuth: each person's account.** You sign in once so agentdesk can list the tools. In Slack, each person connects their own account the first time an agent needs it: they get a private link. The agent then acts as them.

If a tool's description changes, it stops being offered until you grant it again. This protects against tool poisoning.

## 6. Use an agent from Claude Code, Cursor or any MCP client

Every agent is also an MCP server, at `https://<your agentdesk MCP host>/mcp`.

**How to connect**
- **OAuth (recommended):** add the endpoint in your client. Your browser opens agentdesk. Pick the organization and the agents the client may act as. "All agents I can access" is off unless you turn it on.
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
| 1. The manifest | agentdesk generates it for this agent. |
| 2. Create the app | Either paste a Slack **app configuration token** (agentdesk uses it once and does not keep it), or open Slack with the manifest prefilled and paste the app's credentials. |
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
