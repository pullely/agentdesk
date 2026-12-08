import type { ModelMessage, ToolSet } from "ai";
import {
  BUILTIN_SERVER_ID,
  BUILTIN_WILDCARD_NAMES,
  buildSystemPrompt,
  builtinTools,
  exaSearch,
  formatReply,
  mcpToolName,
  resolveModel,
  runAgent,
  storeTools,
  unattendedLine,
  type AskChoice,
  type Grants,
  type PendingApproval,
  type RunStep,
} from "@saas/agent-core";
import {
  createAgentsRepository,
  createVault,
  kekRingFromEnv,
  type AgentsRepository,
  type BotConfigVersion,
  type GrantRow,
} from "@saas/db/agents";
import { createSqlExecutor, type SqlExecutor } from "@saas/db/d1";
import { createMeteringRepository } from "@saas/db/metering";
import { effectiveAvatarUrl } from "@saas/contracts/avatar";
import { recordAudit, toPublicId } from "@saas/worker-kit";
import type { Env } from "./env.js";
import { agentStoreCall } from "./datastore.js";
import { mcpToolsFor } from "./mcp.js";

// THE TURN ENGINE — shared by the ThreadAgent (Slack) and the playground.
// Load the bot's config version, decrypt what it needs from the vault, build
// the granted tool set, run the ported agent loop, and record the run, its
// steps, its usage and an audit event.

export type ConfigChoice = { kind: "draft" } | { kind: "published" } | { kind: "version"; id: string };

export interface LoadedBot {
  version: BotConfigVersion;
  displayName: string;
  avatarUrl: string | null;
  grants: GrantRow[];
}

export async function loadBot(repo: AgentsRepository, orgId: string, projectId: string, choice: ConfigChoice): Promise<LoadedBot | null> {
  let version: BotConfigVersion | null = null;
  if (choice.kind === "version") version = await repo.getVersion(orgId, choice.id);
  else if (choice.kind === "draft") {
    version = (await repo.getVersionByStatus(orgId, projectId, "draft")) ?? (await repo.getVersionByStatus(orgId, projectId, "published"));
  } else version = await repo.getVersionByStatus(orgId, projectId, "published");
  if (!version || version.projectId !== projectId) return null;
  const [profile, project] = await Promise.all([repo.getProfile(orgId, projectId), repo.projectInOrg(orgId, projectId)]);
  // The draft runs on the live grants (what the builder is editing); a
  // published version on the grants snapshotted when it was published. The
  // playground asks for the draft and, when there is none, runs the published
  // prompt and model — still on the live grants, so a tool just granted can be
  // tried before it is published (AD-36).
  const live = choice.kind === "draft" || version.status === "draft";
  const grants = live ? await repo.listGrants(orgId, projectId) : version.toolGrants;
  return {
    version,
    displayName: profile?.displayName ?? project?.name ?? "agentdesk bot",
    avatarUrl: profile?.avatarUrl ?? null,
    grants,
  };
}

/** How the agent posts on the shared app: its name, and its avatar or the generated one (AD-48). */
export function botIdentity(bot: Pick<LoadedBot, "displayName" | "avatarUrl" | "version">, apiOrigin: string | undefined): { username: string; icon_url?: string } {
  const icon = effectiveAvatarUrl(bot.avatarUrl, apiOrigin, toPublicId("prj", bot.version.projectId));
  return { username: bot.displayName, ...(icon ? { icon_url: icon } : {}) };
}

export interface TurnInput {
  orgId: string;
  projectId: string;
  env: string;
  source: "slack" | "playground" | "api" | "job";
  messages: ModelMessage[];
  userName?: string | undefined;
  channelName?: string | undefined;
  channelId?: string | undefined;
  teamId?: string | undefined;
  threadTs?: string | undefined;
  slackUserId?: string | undefined;
  onText?: (text: string) => void | Promise<void>;
  /** Stop at an "ask first" call and return it pending (Slack, AD2). */
  pauseOnApproval?: boolean;
  /** Post a question with buttons in this Slack thread (AD-43); absent off Slack. */
  askChoice?: AskChoice;
  /** A job's agent run (JB-11): the fire it records and the unattended system line. */
  job?: { id: string; name: string; fireId: string; reason: string; channel?: string | null };
  /** The run's step cap; else the config's. */
  maxSteps?: number;
  /** Stops the run; the run is recorded timed_out (a job's max_minutes). */
  abortSignal?: AbortSignal;
  /** Told the run's id as soon as it is recorded. */
  onStart?: (runId: string) => void | Promise<void>;
}

/** A user-scoped connector the person must connect before it can act as them (AD-9). */
export interface AuthLink {
  server: string;
  authorizeUrl: string;
}

export interface TurnResult {
  /** Calls waiting for a person; non-empty only with pauseOnApproval. */
  pending: PendingApproval[];
  /** The model messages this turn produced, to resume from. */
  responseMessages: ModelMessage[];
  /** Connect-your-account links for the person (posted privately). */
  authLinks: AuthLink[];
  runId: string;
  reply: string;
  status: "completed" | "failed" | "suspended" | "timed_out";
  error?: string;
  steps: RunStep[];
  tokensIn: number;
  tokensOut: number;
  latencyMs: number;
  model: string;
}

export function repoFor(env: Env): { db: SqlExecutor; repo: AgentsRepository } {
  if (!env.PLATFORM_DB) throw new Error("PLATFORM_DB is not bound");
  const db = createSqlExecutor(env.PLATFORM_DB);
  return { db, repo: createAgentsRepository(db) };
}

/** The bot's granted tools (built-in and connector) and the grants the policy reads. */
export async function toolsFor(
  env: Env,
  repo: AgentsRepository,
  vault: ReturnType<typeof createVault> | null,
  bot: LoadedBot,
  orgId: string,
  projectId: string,
  person: { slackUserId?: string | undefined; onAuthNeeded?: (server: string, authorizeUrl: string) => void; askChoice?: AskChoice | undefined } = {},
  /**
   * The run the store built-ins write as (DS-4). Without it — the MCP
   * tools.use door — they are not offered: MCP clients reach the datastore
   * through the store_* tools under store.read / store.write (design §4).
   */
  store?: { db: SqlExecutor; runId: string },
): Promise<{ tools: ToolSet; grants: Grants }> {
  const { grants, builtinGranted, mcpGrants } = compileGrants(bot.grants);
  let searchWeb;
  if (builtinGranted.includes("searchWeb") && vault) {
    const exa = (await repo.listModelKeys(orgId)).find((k) => k.provider === "exa" && k.status === "valid");
    const exaKey = exa ? await vault.get(orgId, exa.secretId) : null;
    searchWeb = exaSearch(exaKey);
  }
  const tools: ToolSet = {
    ...(await builtinTools({ granted: builtinGranted, ...(searchWeb ? { searchWeb } : {}), ...(person.askChoice ? { askChoice: person.askChoice } : {}) })),
    ...(store && env.AGENT_STORE
      ? storeTools({ granted: new Set(builtinGranted), call: agentStoreCall(env, store.db, orgId, projectId), by: `run:${store.runId}` })
      : {}),
    ...(await mcpToolsFor(env, repo, orgId, projectId, mcpGrants, grants, person)),
  };
  return { tools, grants };
}

export async function runTurn(env: Env, bot: LoadedBot, input: TurnInput): Promise<TurnResult> {
  const { db, repo } = repoFor(env);
  const started = Date.now();
  const runId = await repo.startRun({
    orgId: input.orgId,
    projectId: input.projectId,
    configVersionId: bot.version.id,
    env: input.env,
    source: input.source,
    teamId: input.teamId ?? null,
    channelId: input.channelId ?? null,
    threadTs: input.threadTs ?? null,
    slackUserId: input.slackUserId ?? null,
    model: bot.version.modelRef,
    jobFireId: input.job?.fireId ?? null,
  });
  if (input.onStart) await Promise.resolve(input.onStart(runId)).catch(() => undefined);

  let result: TurnResult;
  const authLinks: AuthLink[] = [];
  try {
    const ring = kekRingFromEnv(env as unknown as Record<string, unknown>);
    const vault = ring ? createVault(repo, ring) : null;

    // The model: Workers AI, or the bot's BYOK key decrypted for this call.
    let key = null;
    if (!bot.version.modelRef.startsWith("workers-ai:")) {
      const k = bot.version.providerKeyId ? await repo.getModelKey(input.orgId, bot.version.providerKeyId) : null;
      const value = k && vault ? await vault.get(input.orgId, k.secretId) : null;
      if (!k || !value) throw new Error("the bot's model key is missing or the vault is not configured");
      key = { provider: k.provider as "openai" | "anthropic" | "openai-compatible", apiKey: value, baseUrl: k.baseUrl };
    }
    const metadata = { org: input.orgId, project: input.projectId, run: runId, env: input.env };
    const direct = () => resolveModel({ modelRef: bot.version.modelRef, ai: env.AI, gateway: {}, key, metadata });
    let model = env.AI_GATEWAY_ID
      ? resolveModel({
          modelRef: bot.version.modelRef,
          ai: env.AI,
          gateway: { gatewayId: env.AI_GATEWAY_ID, ...(key ? await gatewayUrl(env) : {}) },
          key,
          metadata,
        })
      : direct();

    // The tools: only granted ones reach the model.
    const { tools, grants } = await toolsFor(env, repo, vault, bot, input.orgId, input.projectId, {
      slackUserId: input.slackUserId,
      askChoice: input.askChoice,
      onAuthNeeded: (server, authorizeUrl) => {
        if (!authLinks.some((l) => l.server === server)) authLinks.push({ server, authorizeUrl });
      },
    }, { db, runId });

    const base = buildSystemPrompt({
      botPrompt: bot.version.systemPrompt,
      vars: {
        bot_name: bot.displayName,
        ...(input.userName ? { user_name: input.userName } : {}),
        ...(input.channelName ? { channel: input.channelName } : {}),
      },
      toolNames: Object.keys(tools),
    });
    const system = input.job
      ? `${base}\n\n${unattendedLine({ id: toPublicId("job", input.job.id), name: input.job.name }, { id: toPublicId("jf", input.job.fireId), reason: input.job.reason }, { channel: input.job.channel ?? null })}`
      : base;

    const run = (m: typeof model) => runAgent({
      model: m.model,
      system,
      messages: input.messages,
      tools,
      runtimeContext: {
        orgId: input.orgId,
        projectId: input.projectId,
        ...(input.channelId ? { channelId: input.channelId } : {}),
        ...(input.slackUserId ? { userId: input.slackUserId } : {}),
        grants,
      },
      maxSteps: input.maxSteps ?? bot.version.params.maxSteps ?? 8,
      ...(bot.version.params.temperature !== undefined ? { temperature: bot.version.params.temperature } : {}),
      ...(bot.version.params.maxOutputTokens !== undefined ? { maxOutputTokens: bot.version.params.maxOutputTokens } : {}),
      ...(input.onText ? { onText: input.onText } : {}),
      ...(input.pauseOnApproval ? { pauseOnApproval: true } : {}),
      ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
    });
    let agent: Awaited<ReturnType<typeof run>>;
    try {
      agent = await run(model);
    } catch (e) {
      // AD-28: the AI Gateway named in AI_GATEWAY_ID does not exist in the
      // account (Cloudflare answers 2001 before the model runs, so nothing
      // was said or done). Answer through the model directly rather than fail
      // every run; the gateway only adds logs and caching.
      if (!env.AI_GATEWAY_ID || !isMissingGateway(e)) throw e;
      console.warn(`AI Gateway "${env.AI_GATEWAY_ID}" is not configured; calling the model directly`);
      model = direct();
      agent = await run(model);
    }
    // A stopped stream may end quietly: the time limit is a timeout all the same.
    if (input.abortSignal?.aborted) throw new Error("the run took longer than its time limit");

    result = {
      pending: agent.pending,
      responseMessages: agent.responseMessages,
      authLinks,
      runId,
      reply: agent.pending.length ? agent.text : formatReply(agent.text, agent.outcomes),
      status: agent.pending.length ? "suspended" : "completed",
      steps: agent.steps,
      tokensIn: agent.usage.inputTokens,
      tokensOut: agent.usage.outputTokens,
      latencyMs: Date.now() - started,
      model: `${model.provider}:${model.id}`,
    };
  } catch (e) {
    const timedOut = input.abortSignal?.aborted === true;
    const message = timedOut ? "the run took longer than its time limit" : (e as Error).message?.slice(0, 300) || "error";
    result = {
      pending: [],
      responseMessages: [],
      authLinks,
      runId,
      reply: timedOut
        ? "⌛ I stopped: this run took longer than its time limit."
        : "⚠️ I couldn't answer that — the run failed. An admin can see why in agentdesk (Runs).",
      status: timedOut ? "timed_out" : "failed",
      error: message,
      steps: [],
      tokensIn: 0,
      tokensOut: 0,
      latencyMs: Date.now() - started,
      model: bot.version.modelRef,
    };
  }

  await repo.finishRun(input.orgId, runId, {
    status: result.status,
    tokensIn: result.tokensIn,
    tokensOut: result.tokensOut,
    latencyMs: result.latencyMs,
    error: result.error ?? null,
    steps: result.steps.map((s) => ({
      kind: s.kind,
      tool: s.tool ?? null,
      policyDecision: s.policyDecision ?? null,
      durationMs: s.durationMs,
      io: s.io ?? null,
    })),
  });
  await meter(db, input, runId, result);
  await recordAudit(db, {
    actor: { subjectId: "agent-runtime", subjectType: "service" },
    requestId: runId,
    orgId: input.orgId,
    projectId: input.projectId,
    type: "bot.run.completed",
    source: "agent-runtime-worker",
    subjectKind: "project",
    subjectId: input.projectId,
    payload: { status: result.status, source: input.source, tokensIn: result.tokensIn, tokensOut: result.tokensOut, toolCalls: result.steps.filter((s) => s.kind === "tool").length },
  });
  return result;
}

/** The environment's AI Gateway base URL, from the AI binding (BYOK only). */
async function gatewayUrl(env: Env): Promise<{ baseUrl?: string }> {
  try {
    const gw = (env.AI as unknown as { gateway?: (id: string) => { getUrl: () => Promise<string> } })?.gateway?.(env.AI_GATEWAY_ID!);
    const url = gw ? await gw.getUrl() : null;
    return url ? { baseUrl: url } : {};
  } catch {
    return {};
  }
}

/** Grants → the policy's input map, keyed by the tool name the model sees. */
export function compileGrants(rows: GrantRow[]): { grants: Grants; builtinGranted: string[]; mcpGrants: GrantRow[] } {
  const grants: Grants = {};
  const builtinGranted: string[] = [];
  const mcpGrants: GrantRow[] = [];
  for (const g of rows) {
    const entry = { mode: g.mode, ...(g.argConstraints ? { argConstraints: g.argConstraints } : {}) };
    if (g.serverId === BUILTIN_SERVER_ID) {
      // "*" is every built-in but the store tools, which are granted one by one (DS-4).
      const names = g.toolName === "*" ? [...BUILTIN_WILDCARD_NAMES] : [g.toolName];
      for (const n of names) {
        grants[n] = entry;
        if (g.mode !== "deny" && !builtinGranted.includes(n)) builtinGranted.push(n);
      }
    } else {
      mcpGrants.push(g);
    }
  }
  return { grants, builtinGranted, mcpGrants };
}

export { mcpToolName };

async function meter(db: SqlExecutor, input: TurnInput, runId: string, r: TurnResult): Promise<void> {
  try {
    const repo = createMeteringRepository(db);
    const base = { orgId: input.orgId, projectId: null, resourceId: input.projectId, metadata: { source: input.source, model: r.model } };
    const toolCalls = r.steps.filter((s) => s.kind === "tool").length;
    await repo.ingestUsageBatch([
      { ...base, id: crypto.randomUUID(), metric: "agent_runs", quantity: 1, idempotencyKey: `${runId}:runs` },
      { ...base, id: crypto.randomUUID(), metric: "agent_tokens_in", quantity: r.tokensIn, idempotencyKey: `${runId}:tin` },
      { ...base, id: crypto.randomUUID(), metric: "agent_tokens_out", quantity: r.tokensOut, idempotencyKey: `${runId}:tout` },
      ...(toolCalls ? [{ ...base, id: crypto.randomUUID(), metric: "agent_tool_calls", quantity: toolCalls, idempotencyKey: `${runId}:tools` }] : []),
    ]);
  } catch {
    // Metering is best-effort; the run itself is recorded in agent_runs.
  }
}

/** Cloudflare's "Please configure AI Gateway" (code 2001): the gateway id is unknown. */
export function isMissingGateway(e: unknown): boolean {
  const m = String((e as Error)?.message ?? e);
  return /\b2001\b/.test(m) || /configure AI Gateway/i.test(m);
}
