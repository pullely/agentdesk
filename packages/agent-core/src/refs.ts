// The vocabulary of a bot's config, free of the AI SDK so the config surface
// (bots-worker) can validate without bundling providers.

export const DEFAULT_MODEL_REF = "workers-ai:@cf/zai-org/glm-5.3";

// Workers AI models allowed as a bot's model: the ones that call tools well.
// AD-30: Cloudflare removed kimi-k2.6 and qwen3-30b on 2026-11-20 (error
// 5028); this list follows its recommended replacements.
export const WORKERS_AI_MODELS = [
  "@cf/zai-org/glm-5.3",
  "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
  "@cf/google/gemma-4-26b-a4b-it",
  "@cf/qwen/qwen3.8-27b",
  "@cf/meta/llama-4-scout-17b-16e-instruct",
  "@cf/openai/gpt-oss-120b",
] as const;

/**
 * Models Workers AI no longer serves, and the model a bot saved with one now
 * runs on — so a draft or published version written before the removal keeps
 * answering instead of failing every turn.
 */
export const RETIRED_WORKERS_AI_MODELS: Readonly<Record<string, (typeof WORKERS_AI_MODELS)[number]>> = {
  "@cf/moonshotai/kimi-k2.6": "@cf/zai-org/glm-5.3",
  "@cf/moonshotai/kimi-k2.5": "@cf/zai-org/glm-5.3",
  "@cf/qwen/qwen3-30b-a3b-fp8": "@cf/qwen/qwen3.8-27b",
};

export type Provider = "workers-ai" | "openai" | "anthropic" | "openai-compatible";

export interface ModelRef {
  provider: Provider;
  id: string;
}

export function parseModelRef(ref: string | null | undefined): ModelRef {
  const value = ref && ref.includes(":") ? ref : DEFAULT_MODEL_REF;
  const i = value.indexOf(":");
  const provider = value.slice(0, i) as Provider;
  const raw = value.slice(i + 1);
  const id = provider === "workers-ai" ? (RETIRED_WORKERS_AI_MODELS[raw] ?? raw) : raw;
  if (!["workers-ai", "openai", "anthropic", "openai-compatible"].includes(provider) || !id) {
    throw new Error(`unsupported model ref: ${value}`);
  }
  if (provider === "workers-ai" && !(WORKERS_AI_MODELS as readonly string[]).includes(id)) {
    throw new Error(`Workers AI model not allowed: ${id}`);
  }
  return { provider, id };
}

export const BUILTIN_SERVER_ID = "builtin";

/** The datastore built-ins (agentdesk-agent-datastore DS-4): granted one by one, never by "*". */
export const STORE_TOOL_NAMES = ["storeGet", "storePut", "storeUpdate", "storeDelete", "storeList"] as const;
export type StoreToolName = (typeof STORE_TOOL_NAMES)[number];

export const BUILTIN_TOOL_NAMES = ["getWeather", "throwDice", "searchWeb", "bash", "readFile", "writeFile", "askChoice", ...STORE_TOOL_NAMES] as const;
export type BuiltinToolName = (typeof BUILTIN_TOOL_NAMES)[number];

export const BUILTIN_TOOL_DESCRIPTIONS: Record<BuiltinToolName, string> = {
  getWeather: "Get the current weather for a city (Open-Meteo).",
  throwDice: "Roll a six-sided die.",
  searchWeb: "Search the web with Exa (needs the org's Exa key).",
  bash: "Run one simple shell command in an in-memory sandbox (no network, no host access).",
  readFile: "Read a file from the in-memory sandbox.",
  writeFile: "Write a file in the in-memory sandbox (denied by policy: bots are read-only).",
  askChoice: "Ask a question with 2–5 buttons in the Slack thread; the click comes back as the next message (AD-43).",
  storeGet: "Read an item from the agent's datastore, which it keeps between threads.",
  storePut: "Write a whole item to the agent's datastore (creates the store on first use).",
  storeUpdate: "Change part of an item in the datastore: merge fields, add to numbers, append to lists.",
  storeDelete: "Delete an item from the agent's datastore.",
  storeList: "List the agent's stores, or the items in one store by key prefix or a filter.",
};

/** What a wildcard ("*") builtin grant expands to: every built-in except the store tools. */
export const BUILTIN_WILDCARD_NAMES: readonly BuiltinToolName[] = BUILTIN_TOOL_NAMES.filter(
  (n) => !(STORE_TOOL_NAMES as readonly string[]).includes(n),
);

export function isStoreTool(name: string): name is StoreToolName {
  return (STORE_TOOL_NAMES as readonly string[]).includes(name);
}

/** The name the model sees for an MCP tool: mcp__<server name>__<tool>. */
export function mcpToolName(serverName: string, tool: string): string {
  const clean = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, "_");
  return `mcp__${clean(serverName)}__${clean(tool)}`.slice(0, 64);
}

/** Server names are slugs: they appear in tool names. */
export const SERVER_NAME_RE = /^[a-z][a-z0-9-]{1,30}$/;
