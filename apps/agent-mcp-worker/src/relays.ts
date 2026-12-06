import { normalizeOnly, normalizeOptions, promptBlocks, promptExpiry, PromptInputError, PROMPT_MAX_MINUTES } from "@saas/agent-core/prompts";
import { createPromptsRepository, createRelaysRepository, type AgentMcpRepository, type AgentsRepository, type McpClient, type Relay } from "@saas/db/agents";
import type { SqlExecutor } from "@saas/db/d1";
import { parsePublicId, toPublicId } from "@saas/worker-kit";
import type { Env } from "./env.js";
import { slackCall, voiceFor } from "./slack.js";
import { lenient, ToolError, type Agent, type ToolDef } from "./tools.js";

// agentdesk-slack-relay SR-5 — a relay: one Claude session's thread in Slack,
// as an agent (design §6). relay_start acts as an agent (and asks first where
// the agent's posting does, once for the whole relay); the rest act on the
// relay, which belongs to this connection only.

export const RELAY_ASKER = "relay:";
export const relayAsker = (relay: Pick<Relay, "id">) => `${RELAY_ASKER}${relay.id}`;
export const publicRelayId = (id: string) => toPublicId("rly", id);

const relayArg = { relay: { type: "string", description: "The relay id (rly_…) from relay_start." } };
const strict = (properties: Record<string, unknown>, required: string[]) => ({ type: "object", properties, required, additionalProperties: false });

export const RELAY_TOOLS: ToolDef[] = [
  {
    name: "relay_start",
    capability: "slack.post",
    write: true,
    description:
      "Start a relay: one thread in Slack, as the agent, for this session. Posts a header with the title and returns the relay id. Use it only when the user asked you to use the agentdesk relay. Updates, questions and replies then stay in that thread.",
    inputSchema: strict(
      {
        agent: { type: "string", description: "Which agent speaks: its id (prj_…) or name." },
        channel: { type: "string", description: "A channel the agent is in (see channel_list)." },
        title: { type: "string", maxLength: 200, description: "What this session is doing, e.g. “Refactor billing”." },
      },
      ["channel", "title"],
    ),
  },
  {
    name: "relay_update",
    capability: "slack.post",
    write: true,
    description: "Post a progress update in the relay's thread. With status, also rewrites the status line on the header (e.g. “step 3/7 · running tests”).",
    inputSchema: strict({ ...relayArg, text: { type: "string", maxLength: 4000 }, status: { type: "string", maxLength: 150 } }, ["relay", "text"]),
  },
  {
    name: "relay_ask",
    capability: "slack.post",
    write: true,
    description:
      "Ask the people in the relay's thread. With buttons (2–5), a click is the answer; without, their next reply in the thread is. Read the answer with wait.",
    inputSchema: strict(
      {
        ...relayArg,
        question: { type: "string", maxLength: 3000 },
        buttons: {
          type: "array",
          minItems: 2,
          maxItems: 5,
          items: { type: "object", properties: { label: { type: "string", maxLength: 75 }, value: { type: "string", maxLength: 100 }, style: { type: "string", enum: ["primary", "danger"] } }, required: ["label"], additionalProperties: false },
        },
        only: { type: "array", items: { type: "string" }, maxItems: 20, description: "Slack user ids who may click; default anyone in the channel." },
        expires_in_minutes: { type: "integer", minimum: 1, maximum: PROMPT_MAX_MINUTES, description: "How long buttons stay open; default a day, at most a week." },
      },
      ["relay", "question"],
    ),
  },
  {
    name: "relay_end",
    capability: "slack.post",
    write: true,
    description: "End the relay: post a summary in the thread, withdraw open questions and mark the header ended.",
    inputSchema: strict({ ...relayArg, summary: { type: "string", maxLength: 4000 } }, ["relay", "summary"]),
  },
];

export const RELAY_SCOPED = new Set(["relay_update", "relay_ask", "relay_end"]);

const text = (v: unknown, field: string, max: number): string => {
  if (typeof v !== "string" || !v.trim()) throw new ToolError(`${field} is required.`);
  if (v.length > max) throw new ToolError(`${field} is longer than ${max} characters.`);
  return v.trim();
};

const STATUS_WORD: Record<Relay["status"], string> = { open: "in progress", paused: "paused", stopped: "stopped", ended: "ended" };

/** The header: title, who is relaying, and the status line. */
export function headerBlocks(r: Pick<Relay, "title" | "status" | "statusLine">, clientName: string): unknown[] {
  const line = [`Relay from ${clientName} (MCP)`, STATUS_WORD[r.status], r.statusLine].filter(Boolean).join(" · ");
  return [
    { type: "section", text: { type: "mrkdwn", text: `*${r.title}*` } },
    { type: "context", elements: [{ type: "mrkdwn", text: line }] },
  ];
}

export const publicRelay = (r: Relay) => ({
  relay: publicRelayId(r.id),
  title: r.title,
  status: r.status,
  status_line: r.statusLine,
  channel: r.channelId,
  thread_ts: r.threadTs,
  agent: toPublicId("prj", r.projectId),
});

/** relay_start, acting as `agent` (after any approval). */
export async function startRelay(env: Env, ctx: { repo: AgentsRepository; mcp: AgentMcpRepository; db: SqlExecutor; orgId: string; client: McpClient }, agent: Agent, args: Record<string, unknown>): Promise<unknown> {
  const channel = text(args.channel, "channel", 40);
  const title = text(args.title, "title", 200);
  const where = (await ctx.mcp.agentChannels(ctx.orgId, agent.projectId)).find((c) => c.channelId === channel);
  if (!where) throw new ToolError(`${agent.name} is not in that channel. See channel_list for where it is.`);
  const voice = await voiceFor(env, ctx.repo, ctx.orgId, agent.projectId, where.teamId);
  if (!voice) throw new ToolError("The agent is not connected to that Slack workspace.");
  const draft = { title, status: "open" as const, statusLine: null };
  const out = await slackCall(env, voice.token, "chat.postMessage", { channel, text: `${title} — relay from ${ctx.client.name}`, blocks: headerBlocks(draft, ctx.client.name), unfurl_links: false, ...voice.identity });
  if (!out.ok || !out.ts) throw new ToolError(`Slack: ${out.error ?? "error"}`);
  const relay = await createRelaysRepository(ctx.db).createRelay({ orgId: ctx.orgId, projectId: agent.projectId, clientId: ctx.client.id, teamId: where.teamId, channelId: channel, threadTs: String(out.ts), title });
  return {
    ...publicRelay(relay),
    next: "Post progress with relay_update, ask with relay_ask, and read replies with wait. People reply in this thread.",
  };
}

/** relay_update / relay_ask / relay_end on a relay of this connection. */
export async function runRelayTool(
  env: Env,
  ctx: { repo: AgentsRepository; db: SqlExecutor; orgId: string; client: McpClient },
  tool: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const relays = createRelaysRepository(ctx.db);
  const id = parsePublicId(String(args.relay ?? ""), "rly");
  const relay = id ? await relays.getRelay(ctx.orgId, ctx.client.id, id) : null;
  if (!relay) throw new ToolError("No such relay for this connection.");
  if (relay.status === "ended" || relay.status === "stopped") throw new ToolError(`That relay was ${relay.status}. Start a new one with relay_start if the user wants it.`);
  const voice = await voiceFor(env, ctx.repo, ctx.orgId, relay.projectId, relay.teamId);
  if (!voice) throw new ToolError("The agent is not connected to that Slack workspace.");
  const post = async (body: Record<string, unknown>) => {
    const out = await slackCall(env, voice.token, "chat.postMessage", { channel: relay.channelId, thread_ts: relay.threadTs, unfurl_links: false, ...voice.identity, ...body });
    if (!out.ok) throw new ToolError(`Slack: ${out.error ?? "error"}`);
    return String(out.ts ?? "");
  };
  const header = async (r: Relay) => {
    await slackCall(env, voice.token, "chat.update", { channel: r.channelId, ts: r.threadTs, text: `${r.title} — relay from ${ctx.client.name}`, blocks: headerBlocks(r, ctx.client.name) });
  };

  switch (tool) {
    case "relay_update": {
      const body = text(args.text, "text", 4000);
      const ts = await post({ text: body });
      const status = typeof args.status === "string" && args.status.trim() ? args.status.trim().slice(0, 150) : null;
      if (status) {
        await relays.setStatusLine(relay.id, status);
        await header({ ...relay, statusLine: status });
      }
      return { relay: publicRelayId(relay.id), posted: true, ts, ...(status ? { status_line: status } : {}) };
    }
    case "relay_ask": {
      const question = text(args.question, "question", 3000);
      if (args.buttons === undefined) {
        const ts = await post({ text: question, blocks: [{ type: "section", text: { type: "mrkdwn", text: question } }, { type: "context", elements: [{ type: "mrkdwn", text: "_Reply in this thread to answer._" }] }] });
        return { relay: publicRelayId(relay.id), asked: true, kind: "text", ts, next: "Their reply in the thread comes back from wait." };
      }
      let options;
      try {
        options = normalizeOptions(lenient(args.buttons));
      } catch (e) {
        throw new ToolError(e instanceof PromptInputError ? `buttons: ${e.message}` : "buttons are invalid");
      }
      const prompts = createPromptsRepository(ctx.db);
      const prompt = await prompts.createPrompt({
        orgId: ctx.orgId,
        projectId: relay.projectId,
        teamId: relay.teamId,
        channelId: relay.channelId,
        threadTs: relay.threadTs,
        question,
        options,
        allowedUsers: normalizeOnly(lenient(args.only)),
        askedBy: relayAsker(relay),
        expiresAt: promptExpiry(lenient(args.expires_in_minutes)),
      });
      const ts = await post({ text: question, blocks: promptBlocks({ id: prompt.id, question, options: prompt.options, allowedUsers: prompt.allowedUsers }) });
      await prompts.setPromptMessage(prompt.id, ts, relay.threadTs);
      return { relay: publicRelayId(relay.id), asked: true, kind: "buttons", prompt: toPublicId("mpr", prompt.id), next: "The click comes back from wait." };
    }
    case "relay_end": {
      const summary = text(args.summary, "summary", 4000);
      await post({ text: summary });
      // Withdraw questions still open: later clicks are refused.
      const open = await ctx.db.execute(`SELECT id, message_ts, question FROM agent_prompts WHERE asked_by = $1 AND status = 'open'`, [relayAsker(relay)]);
      for (const p of open.rows) {
        await ctx.db.execute(`UPDATE agent_prompts SET status = 'cancelled' WHERE id = $1 AND status = 'open'`, [p.id]);
        if (p.message_ts) {
          await slackCall(env, voice.token, "chat.update", {
            channel: relay.channelId,
            ts: String(p.message_ts),
            text: `${String(p.question)} (withdrawn)`,
            blocks: [{ type: "section", text: { type: "mrkdwn", text: String(p.question) } }, { type: "context", elements: [{ type: "mrkdwn", text: "_Withdrawn — the relay ended._" }] }],
          });
        }
      }
      const ended = (await relays.setStatus(relay.id, "ended"))!;
      await header(ended);
      return { relay: publicRelayId(relay.id), status: "ended", withdrawn: open.rows.length };
    }
    default:
      throw new ToolError(`Unknown tool: ${tool}`);
  }
}
