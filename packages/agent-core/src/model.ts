import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import type { LanguageModel } from "ai";
import { createWorkersAI } from "workers-ai-provider";

// THE MODEL ROUTER. One function turns a bot's `model_ref` and, for BYOK, its
// decrypted key into an AI SDK LanguageModel, so the agent loop never knows
// which provider it is talking to. Every provider call goes through the
// environment's Cloudflare AI Gateway (logs, caching, per-org rate limits),
// tagged with the org, project and run.
//
import { parseModelRef, type Provider } from "./refs";

export { DEFAULT_MODEL_REF, RETIRED_WORKERS_AI_MODELS, WORKERS_AI_MODELS, parseModelRef, type ModelRef, type Provider } from "./refs";

export interface GatewayConfig {
  /** The gateway's base URL, when the caller already has it (env.AI.gateway(id).getUrl()). */
  baseUrl?: string;
  /** Cloudflare account id the gateway lives in. */
  accountId?: string;
  /** Gateway name, one per environment (agentdesk-stage, agentdesk-prod). */
  gatewayId?: string;
}

export interface ByokKey {
  provider: Exclude<Provider, "workers-ai">;
  apiKey: string;
  baseUrl?: string | null;
}

export interface ResolveModelInput {
  modelRef: string | null | undefined;
  /** The Worker's Workers AI binding. */
  ai?: unknown;
  gateway?: GatewayConfig;
  /** The decrypted BYOK key, for a non-Workers-AI model. Never logged. */
  key?: ByokKey | null;
  /** cf-aig-metadata: who this call is for. */
  metadata?: Record<string, string>;
}

export interface ResolvedModel {
  model: LanguageModel;
  provider: Provider;
  id: string;
  billing: "platform" | "byok";
}

function gatewayBase(g?: GatewayConfig): string | null {
  if (g?.baseUrl) return g.baseUrl.replace(/\/$/, "");
  if (!g?.accountId || !g.gatewayId) return null;
  return `https://gateway.ai.cloudflare.com/v1/${g.accountId}/${g.gatewayId}`;
}

/**
 * AD-29: newer Workers AI models stream chunks carrying the same text twice —
 * as `response` and as `choices[0].delta.content` — and workers-ai-provider
 * 4.0.1 emits both, so every reply came out doubled ("HelloHello"). Wrap the
 * binding so such a chunk keeps only the OpenAI-shaped delta.
 */
export function dedupeWorkersAiStream<T>(ai: T): T {
  const binding = ai as unknown as { run?: (...args: unknown[]) => Promise<unknown> };
  if (!binding || typeof binding.run !== "function") return ai;
  return new Proxy(binding, {
    get(target, prop, receiver) {
      if (prop !== "run") {
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      }
      return async (...args: unknown[]) => {
        const out = await target.run!(...args);
        return out instanceof ReadableStream ? out.pipeThrough(dedupeSse()) : out;
      };
    },
  }) as unknown as T;
}

/** Rewrites `data: {…}` SSE lines, dropping `response` when the chunk also has a content delta. */
export function dedupeSse(): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  const fix = (line: string): string => {
    if (!line.startsWith("data:")) return line;
    const data = line.slice(5).trim();
    if (!data.startsWith("{")) return line;
    try {
      const chunk = JSON.parse(data) as { response?: unknown; choices?: { delta?: { content?: unknown } }[] };
      const content = chunk.choices?.[0]?.delta?.content;
      if (chunk.response != null && chunk.response !== "" && typeof content === "string" && content.length > 0) {
        delete chunk.response;
        return `data: ${JSON.stringify(chunk)}`;
      }
    } catch {
      /* not JSON: pass through */
    }
    return line;
  };
  return new TransformStream({
    transform(bytes, controller) {
      buffer += decoder.decode(bytes, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      if (lines.length) controller.enqueue(encoder.encode(lines.map(fix).join("\n") + "\n"));
    },
    flush(controller) {
      buffer += decoder.decode();
      if (buffer) controller.enqueue(encoder.encode(fix(buffer)));
    },
  });
}

export function resolveModel(input: ResolveModelInput): ResolvedModel {
  const ref = parseModelRef(input.modelRef);
  const headers: Record<string, string> = {};
  if (input.metadata) headers["cf-aig-metadata"] = JSON.stringify(input.metadata);
  const base = gatewayBase(input.gateway);

  if (ref.provider === "workers-ai") {
    if (!input.ai) throw new Error("Workers AI binding is missing");
    const workersAi = createWorkersAI({
      binding: dedupeWorkersAiStream(input.ai) as never,
      ...(input.gateway?.gatewayId
        ? { gateway: { id: input.gateway.gatewayId, metadata: input.metadata } as never }
        : {}),
    });
    return { model: workersAi(ref.id as never), provider: ref.provider, id: ref.id, billing: "platform" };
  }

  const key = input.key;
  if (!key || !key.apiKey) throw new Error(`no ${ref.provider} key is stored for this bot`);
  if (key.provider !== ref.provider) {
    throw new Error(`the bot's key is for ${key.provider}, its model is ${ref.provider}`);
  }

  if (ref.provider === "openai") {
    const openai = createOpenAI({
      apiKey: key.apiKey,
      ...(base ? { baseURL: `${base}/openai` } : {}),
      headers,
    });
    return { model: openai.chat(ref.id), provider: ref.provider, id: ref.id, billing: "byok" };
  }
  if (ref.provider === "anthropic") {
    const anthropic = createAnthropic({
      apiKey: key.apiKey,
      ...(base ? { baseURL: `${base}/anthropic/v1` } : {}),
      headers,
    });
    return { model: anthropic(ref.id), provider: ref.provider, id: ref.id, billing: "byok" };
  }
  // OpenAI-compatible: the key's own base URL (Groq, Together, OpenRouter…).
  if (!key.baseUrl) throw new Error("an OpenAI-compatible key needs a base URL");
  const compat = createOpenAI({ apiKey: key.apiKey, baseURL: key.baseUrl, headers });
  return { model: compat.chat(ref.id), provider: ref.provider, id: ref.id, billing: "byok" };
}

export { verifyProviderKey } from "./verify";
