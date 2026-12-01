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
