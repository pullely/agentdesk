import { asSchema, type ModelMessage } from "ai";
import { isStoreTool, loadToolApproval, redactIo } from "@saas/agent-core";
import { createVault, kekRingFromEnv } from "@saas/db/agents";
import { fail, invalid, ok, readJson } from "@saas/worker-kit";
import type { Env } from "./env.js";
import { loadBot, repoFor, runTurn, toolsFor } from "./engine.js";

// The agent behind its MCP door (AD-22; design §7). agent-mcp-worker has
// already checked the client, the person's access and the agent's MCP
// capability; here the agent itself runs — its published version, its
// grants, its OPA policy — exactly as in Slack.
//
//   POST /internal/mcp/tools  {orgId, projectId}                 its granted tools
//   POST /internal/mcp/ask    {orgId, projectId, question}       a turn of the agent
//   POST /internal/mcp/tool   {orgId, projectId, tool, arguments, approved?}
//                              one granted tool through the policy; "ask first"
//                              answers approve unless the person already approved

const MAX_OUTPUT = 64 * 1024;

export async function handleMcpDoor(request: Request, env: Env, pathname: string, requestId: string): Promise<Response | null> {
  if (request.method !== "POST" || !pathname.startsWith("/internal/mcp/")) return null;
  const body = await readJson<{ orgId?: string; projectId?: string; question?: string; tool?: string; arguments?: Record<string, unknown>; approved?: boolean; client?: string }>(request);
  if (!body?.orgId || !body.projectId) return invalid(requestId, { body: ["orgId and projectId are required"] });
  const { repo } = repoFor(env);
  const bot = await loadBot(repo, body.orgId, body.projectId, { kind: "published" });
  if (!bot) return fail("not_published", "This agent has not been published yet", 409, requestId);
  const ring = kekRingFromEnv(env as unknown as Record<string, unknown>);
  const vault = ring ? createVault(repo, ring) : null;

  if (pathname === "/internal/mcp/tools") {
    const { tools } = await toolsFor(env, repo, vault, bot, body.orgId, body.projectId);
    const out = await Promise.all(
      // The store built-ins never go out through tools.use: MCP clients use the
      // store_* tools under store.read / store.write (DS-4, design §4).
      Object.entries(tools).filter(([name]) => !isStoreTool(name)).map(async ([name, t]) => ({
        name,
        description: String((t as { description?: string }).description ?? name).slice(0, 1024),
        inputSchema: (await asSchema((t as { inputSchema: Parameters<typeof asSchema>[0] }).inputSchema).jsonSchema) as Record<string, unknown>,
      })),
    );
    return ok({ tools: out }, requestId);
  }

  if (pathname === "/internal/mcp/ask") {
    const question = String(body.question ?? "").trim();
    if (!question || question.length > 8000) return invalid(requestId, { question: ["a question, up to 8000 characters"] });
    const messages: ModelMessage[] = [{ role: "user", content: question }];
    const result = await runTurn(env, bot, { orgId: body.orgId, projectId: body.projectId, env: "prod", source: "api", messages, userName: body.client ? `${body.client} (MCP)` : "an MCP client" });
    return ok({ reply: result.reply, status: result.status, runId: result.runId }, requestId);
  }

  if (pathname === "/internal/mcp/tool") {
    const name = String(body.tool ?? "");
    const args = body.arguments ?? {};
    const { tools, grants } = await toolsFor(env, repo, vault, bot, body.orgId, body.projectId);
    const t = tools[name] as { execute?: (input: unknown, opts: unknown) => Promise<unknown> } | undefined;
    if (!t?.execute || isStoreTool(name)) return fail("not_granted", `${name} is not one of this agent's tools`, 404, requestId);
    const toolCallId = `mcp_${crypto.randomUUID()}`;
    const opa = (await loadToolApproval()) as (opts: unknown) => Promise<unknown>;
    const status = (await opa({ toolCall: { toolCallId, toolName: name, input: args }, runtimeContext: { orgId: body.orgId, projectId: body.projectId, grants }, messages: [] })) as { type?: string; reason?: string } | string | undefined;
    const type = typeof status === "string" ? status : status?.type;
    const reason = typeof status === "object" ? status?.reason : undefined;
    if (type === "denied") return ok({ decision: "deny", reason: reason ?? "The agent's policy does not allow this call." }, requestId);
    if (type === "user-approval" && !body.approved) return ok({ decision: "approve", reason: reason ?? "This tool asks first." }, requestId);

    // One run with one step, like any other call the agent makes.
    const started = Date.now();
    const runId = await repo.startRun({ orgId: body.orgId, projectId: body.projectId, configVersionId: bot.version.id, env: "prod", source: "api", model: `mcp:${body.client ?? "client"}`.slice(0, 120) });
    let output: string;
    let failed: string | null = null;
    try {
      const raw = await t.execute(args, { toolCallId, messages: [] });
      output = typeof raw === "string" ? raw : JSON.stringify(raw);
      if (output.length > MAX_OUTPUT) output = `${output.slice(0, MAX_OUTPUT)}…[truncated]`;
    } catch (e) {
      failed = (e as Error).message?.slice(0, 500) || "error";
      output = "";
    }
    await repo.finishRun(body.orgId, runId, {
      status: failed ? "failed" : "completed",
      tokensIn: 0,
      tokensOut: 0,
      latencyMs: Date.now() - started,
      error: failed,
      steps: [{ kind: "tool", tool: name, policyDecision: type === "user-approval" ? "approve" : "allow", durationMs: Date.now() - started, io: redactIo({ input: args, output: failed ?? output }) }],
    });
    return ok({ decision: "allow", runId, ...(failed ? { error: failed } : { output }) }, requestId);
  }
  return null;
}
