import type { AgentsRepository } from "@saas/db/agents";
import type { Env } from "./env.js";

// Plans (AD-19, design §4 step 4): before a turn is handed to its agent, the
// org's usage this calendar month (UTC) is checked against its plan — agent
// runs, and tokens on Workers AI (a BYOK model is the customer's own bill).
// Limits come from billing-worker's entitlements, cached 60 s per isolate.
// Over a limit, the turn is not run and the person who asked is told once a
// month. If billing cannot be reached the turn runs: a billing outage should
// not silence every agent.

export const RUNS_KEY = "limit.agent_runs_monthly";
export const TOKENS_KEY = "limit.ai_tokens_monthly";
const CACHE_MS = 60_000;

interface Limits {
  runs: number | null;
  tokens: number | null;
  at: number;
}

const cache = new Map<string, Limits>();

/** Test seam: forget cached limits. */
export function clearQuotaCache(): void {
  cache.clear();
}

async function limitOf(env: Env, publicOrgId: string, key: string): Promise<number | null | undefined> {
  const res = await env.BILLING_WORKER!.fetch("https://billing.internal/v1/internal/billing/entitlements/check", {
    method: "POST",
    headers: { "content-type": "application/json", "x-internal-caller": "slack-gateway-worker" },
    body: JSON.stringify({ orgId: publicOrgId, entitlementKey: key }),
  });
  if (!res.ok) return undefined;
  const body = (await res.json().catch(() => null)) as { data?: { allowed?: boolean; limitValue?: number | null; reason?: string } } | null;
  const d = body?.data;
  if (!d) return undefined;
  // A disabled entitlement is a limit of zero; "not_configured" is no limit we know of.
  if (d.allowed === false) return d.reason === "disabled" ? 0 : undefined;
  return d.limitValue ?? null;
}

async function limitsFor(env: Env, publicOrgId: string): Promise<Limits | null> {
  const hit = cache.get(publicOrgId);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit;
  if (!env.BILLING_WORKER) return null;
  try {
    const [runs, tokens] = await Promise.all([limitOf(env, publicOrgId, RUNS_KEY), limitOf(env, publicOrgId, TOKENS_KEY)]);
    if (runs === undefined && tokens === undefined) return null;
    const limits = { runs: runs ?? null, tokens: tokens ?? null, at: Date.now() };
    cache.set(publicOrgId, limits);
    return limits;
  } catch (e) {
    console.error("slack-gateway: billing unreachable, not enforcing quota", (e as Error).message);
    return null;
  }
}

export const monthOf = (d = new Date()) => d.toISOString().slice(0, 7);

export type QuotaVerdict = { ok: true } | { ok: false; key: string; used: number; limit: number };

export async function checkQuota(env: Env, repo: AgentsRepository, orgId: string, publicOrgId: string, now = new Date()): Promise<QuotaVerdict> {
  const limits = await limitsFor(env, publicOrgId);
  if (!limits || (limits.runs === null && limits.tokens === null)) return { ok: true };
  const since = `${monthOf(now)}-01T00:00:00.000Z`;
  const usage = await repo.usageSince(orgId, since);
  if (limits.runs !== null && usage.runs >= limits.runs) return { ok: false, key: RUNS_KEY, used: usage.runs, limit: limits.runs };
  if (limits.tokens !== null && usage.workersAiTokens >= limits.tokens) return { ok: false, key: TOKENS_KEY, used: usage.workersAiTokens, limit: limits.tokens };
  return { ok: true };
}

export function overQuotaText(v: Extract<QuotaVerdict, { ok: false }>): string {
  const what = v.key === RUNS_KEY ? `${v.limit.toLocaleString("en-US")} agent runs` : `${v.limit.toLocaleString("en-US")} AI tokens`;
  return `Your agentdesk plan's ${what} for this month are used up, so agents in this workspace won't answer until next month or until an admin upgrades the plan in agentdesk (Settings → Billing). You'll only see this note once this month.`;
}
