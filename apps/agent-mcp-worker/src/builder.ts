import { BUILTIN_SERVER_ID, BUILTIN_TOOL_NAMES } from "@saas/agent-core/refs";
import type { AgentsRepository, McpClient } from "@saas/db/agents";
import { parsePublicId, toPublicId } from "@saas/worker-kit";
import type { Env } from "./env.js";
import { ToolError } from "./tools.js";

// Building agents over MCP (AD-38, design §7b). A connection whose person
// ticked "let it create and edit agents" gets these tools. Each runs AS THAT
// PERSON through bots-worker / slack-gateway-worker over a service binding, so
// the console's own policy checks, validation, plan limits and audit apply.
//
// Drafts only. Changing an agent's tools or channels always asks first (the
// person approves the exact change in the console). Nothing here publishes,
// rolls back, deletes, or touches a secret: publishing stays manual.

export interface BuilderToolDef {
  name: string;
  /** Always creates an approval; applied only when the person approves it. */
  askFirst: boolean;
  description: string;
  inputSchema: Record<string, unknown>;
}

const agentArg = { agent: { type: "string", description: "The agent: its id (prj_…) or name, as builder_agents lists it." } };
const schema = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });

export const BUILDER_TOOLS: BuilderToolDef[] = [
  {
    name: "builder_agents",
    askFirst: false,
    description: "Every agent in the organization you can see, with whether it is live, its draft and published versions, its channels and how many tools it has.",
    inputSchema: schema({}),
  },
  {
    name: "builder_agent_get",
    askFirst: false,
    description: "One agent's configuration: profile, draft and published versions (instructions, model, parameters), granted tools and Slack channels.",
    inputSchema: schema(agentArg, ["agent"]),
  },
  {
    name: "builder_agent_create",
    askFirst: false,
    description:
      "Create a new agent as a draft: no tools and no channels. Optionally give it instructions, a description and a model. It does not answer anywhere until a person publishes it in the agentdesk console.",
    inputSchema: schema(
      {
        name: { type: "string", maxLength: 80 },
        description: { type: "string", maxLength: 500 },
        systemPrompt: { type: "string", maxLength: 20000, description: "The agent's instructions." },
        modelRef: { type: "string", description: "e.g. workers-ai:@cf/zai-org/glm-5.3" },
      },
      ["name"],
    ),
  },
  {
    name: "builder_draft_update",
    askFirst: false,
    description:
      "Edit an agent's draft: name, description, avatar, instructions, model, temperature, max steps. Fields left out keep their value. The published version is untouched; a person publishes the draft in the console.",
    inputSchema: schema(
      {
        ...agentArg,
        name: { type: "string", maxLength: 80 },
        description: { type: "string", maxLength: 500 },
        avatarUrl: { type: "string", description: "An https URL to a square image." },
        systemPrompt: { type: "string", maxLength: 20000 },
        modelRef: { type: "string" },
        temperature: { type: "number", minimum: 0, maximum: 2 },
        maxSteps: { type: "integer", minimum: 1, maximum: 20 },
      },
      ["agent"],
    ),
  },
  {
    name: "builder_playground",
    askFirst: false,
    description: "Send one message to the agent's draft, as the console's playground does, and get its reply and the tools it called. Nothing is posted to Slack.",
    inputSchema: schema({ ...agentArg, message: { type: "string", maxLength: 8000 } }, ["agent", "message"]),
  },
  {
    name: "builder_tools_available",
    askFirst: false,
    description: "The tools an agent could be granted: the built-in ones and every tool of the organization's MCP connectors.",
    inputSchema: schema({}),
  },
  {
    name: "builder_tools_set",
    askFirst: true,
    description:
      "Replace an agent's tool grants. Always asks first: the person who connected this client sees the exact change and approves it in agentdesk; check with approval_status. Takes effect in the draft (and the playground); Slack gets it when a person publishes.",
    inputSchema: schema(
      {
        ...agentArg,
        tools: {
          type: "array",
          maxItems: 200,
          items: schema(
            {
              serverId: { type: "string", description: `"${BUILTIN_SERVER_ID}" or a connector id (mcs_…) from builder_tools_available` },
              toolName: { type: "string" },
              mode: { type: "string", enum: ["allow", "approve", "deny"] },
            },
            ["serverId", "toolName", "mode"],
          ),
        },
      },
      ["agent", "tools"],
    ),
  },
  {
    name: "builder_channels_set",
    askFirst: true,
    description:
      "Replace where an agent answers in Slack (channels for @mentions or every message, DMs, an /agent command name). Always asks first. Channels always run the published version: a draft never reaches Slack before a person publishes it.",
    inputSchema: schema(
      {
        ...agentArg,
        channels: {
          type: "array",
          maxItems: 100,
          items: schema(
            {
              teamId: { type: "string", description: "The Slack workspace id (T…)" },
              trigger: { type: "string", enum: ["mention", "all", "dm", "command"] },
              channelId: { type: "string", description: "For mention and all: the channel id (C…)" },
              commandSlug: { type: "string", description: "For command: the name after /agent" },
            },
            ["teamId", "trigger"],
          ),
        },
      },
      ["agent", "channels"],
    ),
  },
];

export const isBuilderTool = (name: string) => name.startsWith("builder_");
export const builderTool = (name: string) => BUILDER_TOOLS.find((t) => t.name === name);

/** The agent a builder call is about, among the organization's agents. */
export async function resolveBuilderAgent(repo: AgentsRepository, orgId: string, want: unknown): Promise<{ projectId: string; publicId: string; name: string } | null> {
  if (typeof want !== "string" || !want.trim()) return null;
  const w = want.trim();
  const byId = parsePublicId(w, "prj");
  const agents = await repo.listAgents(orgId);
  const a = agents.find((x) => (byId && x.projectId === byId) || x.slug === w.toLowerCase() || (x.displayName ?? x.name).toLowerCase() === w.toLowerCase() || x.name.toLowerCase() === w.toLowerCase());
  return a ? { projectId: a.projectId, publicId: toPublicId("prj", a.projectId), name: a.displayName ?? a.name } : null;
}

interface Ctx {
  repo: AgentsRepository;
  orgId: string;
  client: McpClient;
}

/** A call to bots-worker or slack-gateway-worker as the connecting person. */
async function asPerson(env: Env, ctx: Ctx, target: "bots" | "slack", method: string, path: string, body?: unknown): Promise<any> {
  const worker = target === "bots" ? env.BOTS_WORKER : env.SLACK_GATEWAY_WORKER;
  if (!worker) throw new ToolError("Building agents is not available in this environment.");
  const res = await worker.fetch(`https://${target}.internal/v1/organizations/${toPublicId("org", ctx.orgId)}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      "x-request-id": `req_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`,
      "x-actor-subject-id": toPublicId("usr", ctx.client.grantedBy),
      "x-actor-subject-type": "user",
      "x-agentdesk-via": `mcp:${ctx.client.name}`.slice(0, 120),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const out = (await res.json().catch(() => null)) as { data?: unknown; error?: { message?: string; details?: unknown } } | null;
  if (res.status === 404) throw new ToolError("Not found, or you cannot edit that agent.");
  if (!res.ok) {
    const details = out?.error?.details && typeof out.error.details === "object" && Object.keys(out.error.details).length ? ` ${JSON.stringify(out.error.details)}` : "";
    throw new ToolError(`${out?.error?.message ?? `agentdesk answered ${res.status}`}${details}`);
  }
  return out?.data;
}

const text = (v: unknown, name: string, max: number, required = false): string | undefined => {
  if (v === undefined || v === null) {
    if (required) throw new ToolError(`${name} is required`);
    return undefined;
  }
  if (typeof v !== "string") throw new ToolError(`${name} must be text`);
  if (v.length > max) throw new ToolError(`${name} is too long (at most ${max} characters)`);
  if (required && !v.trim()) throw new ToolError(`${name} is required`);
  return v;
};

const grantKey = (g: { serverId: string; toolName: string }) => `${g.serverId}/${g.toolName}`;

/** A grant list as the console stores it, with ids the bots-worker API takes. */
function normalizeTools(raw: unknown): { serverId: string; toolName: string; mode: "allow" | "approve" | "deny" }[] {
  if (!Array.isArray(raw)) throw new ToolError("tools must be a list");
  if (raw.length > 200) throw new ToolError("at most 200 tools");
  return raw.map((t: any, i) => {
    const mode = t?.mode;
    if (mode !== "allow" && mode !== "approve" && mode !== "deny") throw new ToolError(`tools[${i}].mode is allow, approve or deny`);
    return { serverId: String(t?.serverId ?? ""), toolName: String(t?.toolName ?? ""), mode };
  });
}

function normalizeChannels(raw: unknown) {
  if (!Array.isArray(raw)) throw new ToolError("channels must be a list");
  if (raw.length > 100) throw new ToolError("at most 100 channels");
  // Always the published version: a draft never reaches Slack over MCP.
  return raw.map((c: any) => ({
    teamId: String(c?.teamId ?? ""),
    trigger: String(c?.trigger ?? ""),
    ...(c?.channelId ? { channelId: String(c.channelId) } : {}),
    ...(c?.commandSlug ? { commandSlug: String(c.commandSlug) } : {}),
    runs: "published" as const,
  }));
}

const channelLabel = (c: { trigger: string; channelId?: string | undefined; commandSlug?: string | null | undefined; teamId: string }) =>
  c.trigger === "dm" ? `DMs in ${c.teamId}` : c.trigger === "command" ? `/agent ${c.commandSlug}` : `${c.trigger === "all" ? "every message" : "@mentions"} in ${c.channelId}`;

/**
 * What an ask-first call would change, in words the approver reads:
 * "+ create_contact (allow)", "- writeFile", "search: approve → allow".
 */
export async function describeChange(env: Env, ctx: Ctx, tool: string, projectId: string, input: Record<string, unknown>): Promise<string[]> {
  if (tool === "builder_tools_set") {
    const next = normalizeTools(input.tools);
    const current = await ctx.repo.listGrants(ctx.orgId, projectId);
    const servers = new Map((await ctx.repo.listServers(ctx.orgId)).map((s) => [s.id, s.name]));
    const label = (serverId: string, toolName: string) => {
      const id = serverId === BUILTIN_SERVER_ID ? serverId : parsePublicId(serverId, "mcs") ?? serverId;
      return `${toolName} (${id === BUILTIN_SERVER_ID ? "built-in" : servers.get(id) ?? serverId})`;
    };
    const cur = new Map(current.map((g) => [grantKey({ serverId: g.serverId === BUILTIN_SERVER_ID ? g.serverId : toPublicId("mcs", g.serverId), toolName: g.toolName }), g.mode]));
    const nxt = new Map(next.map((g) => [grantKey(g), g.mode]));
    const lines: string[] = [];
    for (const [k, mode] of nxt) {
      const [s, t] = [k.slice(0, k.indexOf("/")), k.slice(k.indexOf("/") + 1)];
      if (!cur.has(k)) lines.push(`+ ${label(s, t)}: ${mode}`);
      else if (cur.get(k) !== mode) lines.push(`~ ${label(s, t)}: ${cur.get(k)} → ${mode}`);
    }
    for (const [k] of cur) if (!nxt.has(k)) lines.push(`- ${label(k.slice(0, k.indexOf("/")), k.slice(k.indexOf("/") + 1))}`);
    return lines.length ? lines : ["no change"];
  }
  if (tool === "builder_channels_set") {
    const next = normalizeChannels(input.channels);
    const current = (await ctx.repo.listBindings(ctx.orgId)).filter((b) => b.projectId === projectId);
    const key = (c: { teamId: string; trigger: string; channelId?: string | undefined; commandSlug?: string | null | undefined }) => `${c.teamId}|${c.trigger}|${c.channelId ?? ""}|${c.commandSlug ?? ""}`;
    const cur = new Set(current.map((b) => key({ teamId: b.teamId, trigger: b.trigger, channelId: b.channelId || undefined, commandSlug: b.commandSlug })));
    const nxt = new Set(next.map(key));
    const lines = [
      ...next.filter((c) => !cur.has(key(c))).map((c) => `+ ${channelLabel(c)} (published version)`),
      ...current.filter((b) => !nxt.has(key({ teamId: b.teamId, trigger: b.trigger, channelId: b.channelId || undefined, commandSlug: b.commandSlug }))).map((b) => `- ${channelLabel({ ...b, channelId: b.channelId })}`),
    ];
    return lines.length ? lines : ["no change"];
  }
  return [];
}

/** Run a builder tool. Ask-first tools reach here only once approved. */
export async function runBuilderTool(env: Env, ctx: Ctx, tool: string, args: Record<string, unknown>, opts: { approved?: boolean } = {}): Promise<unknown> {
  const def = builderTool(tool);
  if (!def) throw new ToolError(`Unknown tool: ${tool}`);
  if (def.askFirst && opts.approved !== true) throw new ToolError(`${tool} needs the connecting person's approval.`);
  const agentPath = async () => {
    const a = await resolveBuilderAgent(ctx.repo, ctx.orgId, args.agent);
    if (!a) throw new ToolError(`No agent "${String(args.agent ?? "")}" in this organization (see builder_agents).`);
    return { agent: a, path: `/projects/${a.publicId}` };
  };

  switch (tool) {
    case "builder_agents":
      return asPerson(env, ctx, "bots", "GET", "/agents");

    case "builder_agent_get": {
      const { agent, path } = await agentPath();
      const [bot, tools, channels] = await Promise.all([
        asPerson(env, ctx, "bots", "GET", `${path}/bot`),
        asPerson(env, ctx, "bots", "GET", `${path}/grants`),
        env.SLACK_GATEWAY_WORKER ? asPerson(env, ctx, "slack", "GET", `${path}/slack/bindings`).catch(() => null) : Promise.resolve(null),
      ]);
      const version = (v: any) => (v ? { version: v.version, status: v.status, systemPrompt: v.systemPrompt, modelRef: v.modelRef, params: v.params, editedVia: v.editedVia ?? null, publishedAt: v.publishedAt } : null);
      return { id: agent.publicId, profile: bot?.profile ?? null, draft: version(bot?.draft), published: version(bot?.published), tools, channels };
    }

    case "builder_agent_create": {
      const name = text(args.name, "name", 80, true)!.trim();
      const description = text(args.description, "description", 500);
      const systemPrompt = text(args.systemPrompt, "systemPrompt", 20000);
      const modelRef = text(args.modelRef, "modelRef", 200);
      // Blank: no tools and no channels. Those ask first, separately.
      const created = await asPerson(env, ctx, "bots", "POST", "/agents", { name, template: "blank" });
      const path = `/projects/${created.id}`;
      if (description !== undefined) await asPerson(env, ctx, "bots", "PUT", `${path}/bot`, { displayName: name, description });
      // Always written over MCP, so the draft is marked as such.
      const draft = await asPerson(env, ctx, "bots", "PUT", `${path}/bot/draft`, { ...(systemPrompt !== undefined ? { systemPrompt } : {}), ...(modelRef !== undefined ? { modelRef } : {}) });
      return { id: created.id, name, status: "draft", draftVersion: draft?.version ?? null, next: "Grant tools with builder_tools_set and pick channels with builder_channels_set (both ask first); a person publishes it in the agentdesk console." };
    }

    case "builder_draft_update": {
      const { agent, path } = await agentPath();
      const name = text(args.name, "name", 80);
      const description = text(args.description, "description", 500);
      const avatarUrl = text(args.avatarUrl, "avatarUrl", 2000);
      const out: Record<string, unknown> = { id: agent.publicId };
      if (name !== undefined || description !== undefined || avatarUrl !== undefined) {
        // The profile endpoint replaces every field: start from what is there.
        const bot = await asPerson(env, ctx, "bots", "GET", `${path}/bot`);
        const p = bot?.profile ?? {};
        out.profile = await asPerson(env, ctx, "bots", "PUT", `${path}/bot`, {
          displayName: name ?? p.displayName ?? agent.name,
          description: description ?? p.description ?? undefined,
          avatarUrl: avatarUrl ?? p.avatarUrl ?? undefined,
        });
      }
      const params: Record<string, unknown> = {};
      if (args.temperature !== undefined) params.temperature = args.temperature;
      if (args.maxSteps !== undefined) params.maxSteps = args.maxSteps;
      const systemPrompt = text(args.systemPrompt, "systemPrompt", 20000);
      const modelRef = text(args.modelRef, "modelRef", 200);
      const draft = await asPerson(env, ctx, "bots", "PUT", `${path}/bot/draft`, {
        ...(systemPrompt !== undefined ? { systemPrompt } : {}),
        ...(modelRef !== undefined ? { modelRef } : {}),
        ...(Object.keys(params).length ? { params } : {}),
      });
      out.draft = { version: draft.version, systemPrompt: draft.systemPrompt, modelRef: draft.modelRef, params: draft.params };
      out.note = "Saved to the draft. A person publishes it in the agentdesk console.";
      return out;
    }

    case "builder_playground": {
      const { path } = await agentPath();
      const message = text(args.message, "message", 8000, true)!;
      const data = await asPerson(env, ctx, "bots", "POST", `${path}/bot/playground`, { messages: [{ role: "user", content: message }] });
      const steps = (data?.run?.steps ?? []) as { kind: string; tool: string | null; policyDecision: string | null }[];
      return { reply: data?.reply, toolsCalled: steps.filter((s) => s.kind === "tool").map((s) => ({ tool: s.tool, decision: s.policyDecision })), runId: data?.run?.id, status: data?.run?.status };
    }

    case "builder_tools_available": {
      const servers = await ctx.repo.listServers(ctx.orgId);
      return {
        builtin: { serverId: BUILTIN_SERVER_ID, tools: [...BUILTIN_TOOL_NAMES] },
        connectors: servers.map((s) => ({ serverId: toPublicId("mcs", s.id), name: s.name, status: s.status, tools: s.tools.map((t) => ({ toolName: t.name, description: t.description.slice(0, 300) })) })),
      };
    }

    case "builder_tools_set": {
      const { path } = await agentPath();
      const grants = normalizeTools(args.tools);
      return { tools: await asPerson(env, ctx, "bots", "PUT", `${path}/grants`, { grants }), note: "Applied to the draft. Slack gets these tools when a person publishes it in the console." };
    }

    case "builder_channels_set": {
      const { path } = await agentPath();
      return { channels: await asPerson(env, ctx, "slack", "PUT", `${path}/slack/bindings`, { bindings: normalizeChannels(args.channels) }) };
    }

    default:
      throw new ToolError(`Unknown tool: ${tool}`);
  }
}

/** SR-6: create a blank agent as the connecting person (the relay agent bundle). */
export async function createAgentAsPerson(env: Env, ctx: Ctx, name: string, description?: string): Promise<{ id: string }> {
  const created = await asPerson(env, ctx, "bots", "POST", "/agents", { name, template: "blank" });
  if (description) await asPerson(env, ctx, "bots", "PUT", `/projects/${created.id}/bot`, { displayName: name, description });
  return { id: String(created.id) };
}
