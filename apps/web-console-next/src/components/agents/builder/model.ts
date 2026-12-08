/**
 * The agent builder's pure model (CR-5, design §5 of
 * agentdesk-console-redesign): the draft-vs-published change list behind the
 * header count and the Publish dialog, tool modes and grants, the tool
 * catalogue for Add tools, model choices and the outline's done marks.
 * Dependency-free so it is unit-testable.
 */

import type { AgentRun, BotConfigVersion, GrantMode, McpServer, ModelKey, RunStep, SlackBinding, ToolGrant } from "@saas/contracts/agents";

/* ---------- models ---------- */

/** Keep in step with WORKERS_AI_MODELS in packages/agent-core/src/refs.ts (AD-30). */
export const WORKERS_AI = [
  "@cf/zai-org/glm-5.3",
  "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
  "@cf/google/gemma-4-26b-a4b-it",
  "@cf/qwen/qwen3.8-27b",
  "@cf/meta/llama-4-scout-17b-16e-instruct",
  "@cf/openai/gpt-oss-120b",
];

/** Removed by Cloudflare on 2026-11-20; a bot saved with one runs on its replacement. */
export const RETIRED: Record<string, string> = {
  "workers-ai:@cf/moonshotai/kimi-k2.6": "workers-ai:@cf/zai-org/glm-5.3",
  "workers-ai:@cf/moonshotai/kimi-k2.5": "workers-ai:@cf/zai-org/glm-5.3",
  "workers-ai:@cf/qwen/qwen3-30b-a3b-fp8": "workers-ai:@cf/qwen/qwen3.8-27b",
};

export const DEFAULT_MODEL = `workers-ai:${WORKERS_AI[0]}`;

export function currentModel(ref: string | null | undefined): string {
  const m = ref || DEFAULT_MODEL;
  return RETIRED[m] ?? m;
}

export interface ModelChoice {
  ref: string;
  provider: string;
  name: string;
  /** Needs one of the org's model keys. */
  byok: boolean;
}

const BYOK_MODELS: Record<string, string[]> = {
  openai: ["gpt-4o", "gpt-4o-mini"],
  anthropic: ["claude-sonnet-5-5", "claude-haiku-5-5"],
};
const PROVIDER_LABELS: Record<string, string> = { "workers-ai": "Workers AI", openai: "OpenAI", anthropic: "Anthropic" };

/** Workers AI always; OpenAI and Anthropic when the org has a valid key for them. */
export function modelChoices(keys: readonly Pick<ModelKey, "provider" | "status">[]): ModelChoice[] {
  const out: ModelChoice[] = WORKERS_AI.map((m) => ({ ref: `workers-ai:${m}`, provider: "Workers AI", name: m.replace(/^@cf\/[^/]+\//, ""), byok: false }));
  for (const [provider, models] of Object.entries(BYOK_MODELS)) {
    if (!keys.some((k) => k.provider === provider && k.status === "valid")) continue;
    for (const m of models) out.push({ ref: `${provider}:${m}`, provider: PROVIDER_LABELS[provider]!, name: m, byok: true });
  }
  return out;
}

/** "workers-ai:@cf/zai-org/glm-5.3" → "Workers AI · glm-5.3". */
export function modelLabel(ref: string): string {
  const i = ref.indexOf(":");
  if (i < 0) return ref;
  const provider = ref.slice(0, i);
  const name = ref.slice(i + 1).replace(/^@cf\/[^/]+\//, "");
  return `${PROVIDER_LABELS[provider] ?? provider} · ${name}`;
}

/* ---------- tools ---------- */

export const BUILTINS = [
  "getWeather",
  "throwDice",
  "searchWeb",
  "bash",
  "readFile",
  "writeFile",
  "askChoice",
  // agentdesk-agent-datastore DS-4: the agent's own datastore, granted one by one.
  "storeGet",
  "storePut",
  "storeUpdate",
  "storeDelete",
  "storeList",
];

/** The one-line hint Add tools shows under a built-in (the store tools need one most). */
export const BUILTIN_HINTS: Record<string, string> = {
  storeGet: "Read a value it saved earlier, in any thread.",
  storePut: "Save a value to remember across threads.",
  storeUpdate: "Change part of a saved value: set fields, count, add to a list.",
  storeDelete: "Forget a saved value.",
  storeList: "List its stores, or the values in one.",
};
export const BUILTIN_SERVER = "builtin";

/** The three segments a tool row shows. A stored "deny" reads as Off: neither reaches the model. */
export type ToolMode = "allow" | "approve" | "off";

export const TOOL_MODE_LABELS: Record<ToolMode, string> = { allow: "Allow", approve: "Ask first", off: "Off" };

export function toolMode(mode: GrantMode | undefined): ToolMode {
  return mode === "allow" || mode === "approve" ? mode : "off";
}

export function grantKey(g: Pick<ToolGrant, "serverId" | "toolName">): string {
  return `${g.serverId}/${g.toolName}`;
}

/** The grants after setting one tool's mode: Off drops it, anything else adds or updates it in place. */
export function withToolMode(grants: readonly ToolGrant[], serverId: string, toolName: string, mode: ToolMode): ToolGrant[] {
  const key = grantKey({ serverId, toolName });
  const rest = grants.filter((g) => grantKey(g) !== key);
  if (mode === "off") return rest;
  const existing = grants.find((g) => grantKey(g) === key);
  const next: ToolGrant = existing ? { ...existing, mode } : { serverId, toolName, mode };
  const i = grants.findIndex((g) => grantKey(g) === key);
  if (i < 0) return [...rest, next];
  const out = [...grants];
  out[i] = next;
  return out;
}

export interface ToolGroup {
  id: string;
  name: string;
  tools: { name: string; description: string }[];
}

/** What Add tools lists: the built-ins, then each connector's tools by integration. */
export function toolCatalog(servers: readonly Pick<McpServer, "id" | "name" | "status" | "tools">[]): ToolGroup[] {
  return [
    { id: BUILTIN_SERVER, name: "Built-in", tools: BUILTINS.map((name) => ({ name, description: BUILTIN_HINTS[name] ?? "" })) },
    ...servers.filter((s) => s.status !== "disabled" && s.tools.length > 0).map((s) => ({ id: s.id, name: s.name, tools: s.tools })),
  ];
}

/** The integration a grant's tool comes from, for its row. */
export function serverName(serverId: string, servers: readonly Pick<McpServer, "id" | "name">[]): string {
  if (serverId === BUILTIN_SERVER) return "Built-in";
  return servers.find((s) => s.id === serverId)?.name ?? "Connector";
}

/* ---------- what publishing changes ---------- */

export interface Change {
  what: "Instructions" | "Model" | "Settings" | "Tools";
  before: string;
  after: string;
}

export function grantLabel(g: ToolGrant): string {
  return `${g.serverId === BUILTIN_SERVER ? "" : "connector "}${g.toolName === "*" ? "all tools" : g.toolName}: ${g.mode === "approve" ? "ask first" : g.mode}`;
}

/**
 * The draft's changes against the published version. Tools compare the live
 * grants (the grants API) with the published snapshot, since grants save
 * outside the draft. Never published: everything in the draft is a change.
 */
export function draftChanges(
  published: Pick<BotConfigVersion, "systemPrompt" | "modelRef" | "params" | "toolGrants"> | null,
  draft: Pick<BotConfigVersion, "systemPrompt" | "modelRef" | "params"> | null,
  grants: readonly ToolGrant[] | null,
): Change[] {
  if (!draft) return [];
  const rows: Change[] = [];
  if ((published?.systemPrompt ?? "") !== draft.systemPrompt) rows.push({ what: "Instructions", before: published?.systemPrompt || "—", after: draft.systemPrompt || "—" });
  if ((published?.modelRef ?? "") !== draft.modelRef) rows.push({ what: "Model", before: published ? modelLabel(published.modelRef) : "—", after: modelLabel(draft.modelRef) });
  const p0 = JSON.stringify(sortKeys(published?.params ?? {}));
  const p1 = JSON.stringify(sortKeys(draft.params));
  if (p0 !== p1) rows.push({ what: "Settings", before: paramsLabel(published?.params ?? {}), after: paramsLabel(draft.params) });
  if (grants) {
    const g0 = (published?.toolGrants ?? []).map(grantLabel).sort().join(", ");
    const g1 = grants.map(grantLabel).sort().join(", ");
    if (g0 !== g1) rows.push({ what: "Tools", before: g0 || "none", after: g1 || "none" });
  }
  return rows;
}

function sortKeys(o: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)));
}

export function paramsLabel(p: { temperature?: number; maxSteps?: number; maxOutputTokens?: number }): string {
  const parts: string[] = [];
  if (p.temperature !== undefined) parts.push(`temperature ${p.temperature}`);
  if (p.maxSteps !== undefined) parts.push(`${p.maxSteps} steps`);
  if (p.maxOutputTokens !== undefined) parts.push(`${p.maxOutputTokens} output tokens`);
  return parts.join(" · ") || "defaults";
}

/** Grant counts for the Publish dialog's summary. */
export function grantCounts(grants: readonly ToolGrant[]): { allow: number; approve: number } {
  return { allow: grants.filter((g) => g.mode === "allow").length, approve: grants.filter((g) => g.mode === "approve").length };
}

/* ---------- where it answers ---------- */

export const TRIGGER_LABELS: Record<SlackBinding["trigger"], string> = {
  mention: "@mention in a channel",
  all: "Every message in a channel",
  dm: "Direct messages",
  command: "/agent command",
  relay: "Relays from Claude sessions (never answers by itself)",
};

export function bindingLabel(b: SlackBinding): string {
  if (b.trigger === "dm") return TRIGGER_LABELS.dm;
  if (b.trigger === "command") return `/agent ${b.commandSlug ?? ""}`.trim();
  return `${b.trigger === "all" ? "Every message" : "@mention"} in ${b.channelId || "a channel"}`;
}

/* ---------- instructions ---------- */

export const PROMPT_VARIABLES = ["{{bot_name}}", "{{user_name}}", "{{channel}}", "{{date}}"];

export function variablesUsed(prompt: string): string[] {
  return PROMPT_VARIABLES.filter((v) => prompt.includes(v));
}

/* ---------- the outline ---------- */

export type SectionId = "details" | "instructions" | "model" | "tools" | "answers";

export const SECTIONS: { id: SectionId; label: string }[] = [
  { id: "details", label: "Details" },
  { id: "instructions", label: "Instructions" },
  { id: "model", label: "Model" },
  { id: "tools", label: "Tools" },
  { id: "answers", label: "Where it answers" },
];

export function sectionsDone(s: {
  name: string;
  prompt: string;
  modelRef: string;
  byokKeyMissing: boolean;
  grants: number;
  bindings: number;
}): Record<SectionId, boolean> {
  return {
    details: s.name.trim().length > 0,
    instructions: s.prompt.trim().length > 0,
    model: s.modelRef.length > 0 && !s.byokKeyMissing,
    tools: s.grants > 0,
    answers: s.bindings > 0,
  };
}

/* ---------- runs (CR-6) ---------- */

type RunLike = Pick<AgentRun, "source" | "channelId" | "latencyMs" | "startedAt" | "finishedAt" | "status">;

/** Where a run came from: "Slack · C0INCOPS", "Slack · DM", "Test pane", "API". */
export function runWhere(r: Pick<AgentRun, "source" | "channelId">): string {
  if (r.source === "playground") return "Test pane";
  if (r.source === "api") return "API";
  if (r.source === "job") return r.channelId ? `Job · ${r.channelId}` : "Job · silent";
  return `Slack · ${r.channelId ? r.channelId : "DM"}`;
}

/** Milliseconds: the recorded latency, else finish minus start, else null while running. */
export function runDurationMs(r: RunLike): number | null {
  if (r.latencyMs !== null) return r.latencyMs;
  if (!r.finishedAt) return null;
  const d = Date.parse(r.finishedAt) - Date.parse(r.startedAt);
  return Number.isFinite(d) && d >= 0 ? d : null;
}

export function formatMs(ms: number | null): string {
  if (ms === null) return "–";
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
}

export const RUN_STATUS_LABELS: Record<AgentRun["status"], string> = {
  running: "Running",
  completed: "Completed",
  failed: "Failed",
  suspended: "Waiting for approval",
  timed_out: "Timed out",
};

/** The version number a run used, from the agent's versions; null when unknown. */
export function runVersion(r: Pick<AgentRun, "configVersionId">, versions: readonly Pick<BotConfigVersion, "id" | "version">[]): number | null {
  return versions.find((v) => v.id === r.configVersionId)?.version ?? null;
}

export interface WaterfallBar {
  seq: number;
  /** Percent of the run's step time, from the left. */
  offset: number;
  width: number;
}

/**
 * Bars for the step waterfall. Steps carry a duration but no start time, so
 * they are laid end to end in order; a step with no duration gets a sliver.
 */
export function waterfall(steps: readonly Pick<RunStep, "seq" | "durationMs">[]): WaterfallBar[] {
  const total = steps.reduce((n, s) => n + (s.durationMs ?? 0), 0);
  if (total === 0) return steps.map((s, i) => ({ seq: s.seq, offset: (i / Math.max(steps.length, 1)) * 100, width: 100 / Math.max(steps.length, 1) }));
  let at = 0;
  return steps.map((s) => {
    const w = ((s.durationMs ?? 0) / total) * 100;
    const bar = { seq: s.seq, offset: Math.min(at, 99.5), width: Math.max(w, 0.5) };
    at += w;
    return bar;
  });
}

export function toolCalls(steps: readonly Pick<RunStep, "kind" | "policyDecision">[]): { total: number; allowed: number; denied: number; asked: number } {
  const tools = steps.filter((s) => s.kind === "tool" || s.kind === "approval");
  return {
    total: tools.length,
    allowed: tools.filter((s) => s.policyDecision === "allow").length,
    denied: tools.filter((s) => s.policyDecision === "deny").length,
    asked: tools.filter((s) => s.policyDecision === "approve" || s.kind === "approval").length,
  };
}

/* ---------- summaries (CR-7: sub-tabs, phone rows and the summary column) ---------- */

/** "7 granted · 2 ask first"; "None yet" with no grants. */
export function grantSummary(grants: readonly ToolGrant[]): string {
  if (grants.length === 0) return "None yet";
  const { approve } = grantCounts(grants);
  return `${grants.length} granted${approve ? ` · ${approve} ask first` : ""}`;
}

/** Where it answers, as one line: "@mention in C1, Direct messages". */
export function answersSummary(bindings: readonly SlackBinding[]): string {
  return bindings.length ? bindings.map(bindingLabel).join(", ") : "Not in Slack yet";
}

/** "95 characters · 1 variable"; "Not written yet" when empty. */
export function instructionsSummary(prompt: string): string {
  if (!prompt.trim()) return "Not written yet";
  const n = variablesUsed(prompt).length;
  return `${prompt.length} characters${n ? ` · ${n} ${n === 1 ? "variable" : "variables"}` : ""}`;
}

/** A short relative time: "just now", "4 min ago", "3 h ago", "2 d ago". */
export function timeAgo(iso: string, now: number = Date.now()): string {
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}
