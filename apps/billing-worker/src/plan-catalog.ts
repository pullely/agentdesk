import type { EntitlementValueType } from "@saas/db/billing";

/**
 * Provider-neutral plan catalog (Task 0128 / B11).
 *
 * Pure data + helpers (no DB, no fetch) so the catalog and the per-plan
 * entitlement set can be unit-tested in isolation. This is the single source of
 * truth for which entitlements a plan grants. The billing-worker materializes
 * these into `billing_entitlements` rows when a plan is assigned to an org
 * (see `handlers/assign-plan.ts`), so policy/product surfaces read real
 * per-org rows rather than the PR-#209 hard-coded fallback.
 *
 * Plans are global catalog rows (`billing_plans`); they are ensured idempotently
 * on first assignment (`createPlan` is `ON CONFLICT (code) DO NOTHING`), so no
 * data migration is required for the lifecycle to work. `priceAmountCents` is a
 * nominal display price only — a payment provider remains the source of truth
 * once B6 wires Stripe behind the adapter seam.
 */

export interface PlanEntitlementDef {
  entitlementKey: string;
  valueType: EntitlementValueType;
  enabled: boolean;
  /** quantity limit; null = unlimited (when enabled). boolean/feature use null. */
  limitValue: number | null;
}

export interface PlanDefinition {
  /** Stable plan row id (billing_plans.id) — exposed verbatim as the public id. */
  id: string;
  /** Stable machine code (billing_plans.code) — the assignment key. */
  code: string;
  name: string;
  description: string;
  billingInterval: "month" | "year" | "none";
  priceAmountCents: number;
  priceCurrency: string;
  entitlements: PlanEntitlementDef[];
}

/** The plan code assigned to every organization at bootstrap. */
export const DEFAULT_PLAN_CODE = "free";

/**
 * The catalog — the decided flat tiers for the `saas-multi-org-billing` epic
 * (D5: Free / Pro / Business / Enterprise; see
 * `specs/epics/saas-multi-org-billing/design.md` §3).
 *
 * Two account-level multi-org keys join the per-org limits:
 *   - `feature.multi_org` (boolean) — may an account own more than one org.
 *   - `limit.organizations` (quantity) — how many orgs the account may own.
 * Per D3 (per-org inherited limits), every other key is a per-org limit that
 * applies to each org the account owns; only `limit.organizations` is
 * account-level. Multi-org unlocks at Business.
 *
 * These keys are materialized like any other entitlement, but **nothing reads
 * them yet** — the org-creation gate is MO2 — so adding them is behavior-neutral
 * beyond the rows that get written on plan assignment.
 *
 * No-regress rule: never reduce a limit on an in-use plan code (every org is on
 * `free`). `free` therefore keeps `limit.environments = 3` (its current value)
 * even though the D5 table proposed 2 — raising the table value, never lowering
 * the live one. Keep `free`'s values >= the PR-#209 stopgap for the same reason.
 *
 * `priceAmountCents` is a nominal display price only; a payment provider is the
 * source of truth once the provider adapter (billing-provider-abstraction) is
 * wired. `enterprise` is sold via "contact sales", so it has no self-serve price
 * (`billingInterval: "none"`, `priceAmountCents: 0`) and no provider product.
 * For quantity limits, `enabled: true` + `limitValue: null` means unlimited.
 */
export const PLAN_CATALOG: PlanDefinition[] = [
  {
    id: "plan_free",
    code: "free",
    name: "Free",
    description: "Starter tier for new organizations.",
    billingInterval: "month",
    priceAmountCents: 0,
    priceCurrency: "usd",
    entitlements: [
      // agentdesk (AD-47): a project is an agent; the free tier holds 15.
      { entitlementKey: "limit.projects", valueType: "quantity", enabled: true, limitValue: 15 },
      { entitlementKey: "limit.environments", valueType: "quantity", enabled: true, limitValue: 3 },
      { entitlementKey: "limit.members", valueType: "quantity", enabled: true, limitValue: 5 },
      { entitlementKey: "feature.custom_domains", valueType: "boolean", enabled: false, limitValue: null },
      { entitlementKey: "feature.multi_org", valueType: "boolean", enabled: false, limitValue: null },
      { entitlementKey: "limit.organizations", valueType: "quantity", enabled: true, limitValue: 1 },
      // agentdesk (AD-19): agent runs and Workers AI tokens per calendar month (UTC).
      { entitlementKey: "limit.agent_runs_monthly", valueType: "quantity", enabled: true, limitValue: 300 },
      { entitlementKey: "limit.ai_tokens_monthly", valueType: "quantity", enabled: true, limitValue: 1_000_000 },
      // agentdesk-agent-datastore (DS-3): per-agent datastore limits; writes per org a month.
      { entitlementKey: "limit.datastore_item_bytes", valueType: "quantity", enabled: true, limitValue: 65_536 },
      { entitlementKey: "limit.datastore_agent_bytes", valueType: "quantity", enabled: true, limitValue: 10_485_760 },
      { entitlementKey: "limit.datastore_agent_items", valueType: "quantity", enabled: true, limitValue: 10_000 },
      { entitlementKey: "limit.datastore_stores", valueType: "quantity", enabled: true, limitValue: 10 },
      { entitlementKey: "limit.datastore_writes_monthly", valueType: "quantity", enabled: true, limitValue: 100_000 },
      // agentdesk-agent-jobs (JB-4): jobs per agent, the shortest schedule gap, fires per org a month, agent runs (design §8).
      { entitlementKey: "limit.jobs_per_agent", valueType: "quantity", enabled: true, limitValue: 3 },
      { entitlementKey: "limit.job_min_interval_minutes", valueType: "quantity", enabled: true, limitValue: 60 },
      { entitlementKey: "limit.job_fires_monthly", valueType: "quantity", enabled: true, limitValue: 1_000 },
      { entitlementKey: "limit.job_agent_runs", valueType: "boolean", enabled: false, limitValue: null },
    ],
  },
  {
    id: "plan_pro",
    code: "pro",
    name: "Pro",
    description: "Higher limits and premium features for growing teams.",
    billingInterval: "month",
    priceAmountCents: 2000,
    priceCurrency: "usd",
    entitlements: [
      { entitlementKey: "limit.projects", valueType: "quantity", enabled: true, limitValue: 25 },
      { entitlementKey: "limit.environments", valueType: "quantity", enabled: true, limitValue: 3 },
      { entitlementKey: "limit.members", valueType: "quantity", enabled: true, limitValue: 20 },
      { entitlementKey: "feature.custom_domains", valueType: "boolean", enabled: true, limitValue: null },
      { entitlementKey: "feature.multi_org", valueType: "boolean", enabled: false, limitValue: null },
      { entitlementKey: "limit.organizations", valueType: "quantity", enabled: true, limitValue: 1 },
      // agentdesk (AD-19): agent runs and Workers AI tokens per calendar month (UTC).
      { entitlementKey: "limit.agent_runs_monthly", valueType: "quantity", enabled: true, limitValue: 5_000 },
      { entitlementKey: "limit.ai_tokens_monthly", valueType: "quantity", enabled: true, limitValue: 20_000_000 },
      // agentdesk-agent-datastore (DS-3): per-agent datastore limits; writes per org a month.
      { entitlementKey: "limit.datastore_item_bytes", valueType: "quantity", enabled: true, limitValue: 262_144 },
      { entitlementKey: "limit.datastore_agent_bytes", valueType: "quantity", enabled: true, limitValue: 104_857_600 },
      { entitlementKey: "limit.datastore_agent_items", valueType: "quantity", enabled: true, limitValue: 100_000 },
      { entitlementKey: "limit.datastore_stores", valueType: "quantity", enabled: true, limitValue: 50 },
      { entitlementKey: "limit.datastore_writes_monthly", valueType: "quantity", enabled: true, limitValue: 2_000_000 },
      // agentdesk-agent-jobs (JB-4): jobs per agent, the shortest schedule gap, fires per org a month, agent runs (design §8).
      { entitlementKey: "limit.jobs_per_agent", valueType: "quantity", enabled: true, limitValue: 20 },
      { entitlementKey: "limit.job_min_interval_minutes", valueType: "quantity", enabled: true, limitValue: 5 },
      { entitlementKey: "limit.job_fires_monthly", valueType: "quantity", enabled: true, limitValue: 50_000 },
      { entitlementKey: "limit.job_agent_runs", valueType: "boolean", enabled: true, limitValue: null },
    ],
  },
  {
    id: "plan_business",
    code: "business",
    name: "Business",
    description: "Multi-organization ownership, higher limits, and team scale.",
    billingInterval: "month",
    priceAmountCents: 9900,
    priceCurrency: "usd",
    entitlements: [
      { entitlementKey: "limit.projects", valueType: "quantity", enabled: true, limitValue: 100 },
      { entitlementKey: "limit.environments", valueType: "quantity", enabled: true, limitValue: 5 },
      { entitlementKey: "limit.members", valueType: "quantity", enabled: true, limitValue: 50 },
      { entitlementKey: "feature.custom_domains", valueType: "boolean", enabled: true, limitValue: null },
      { entitlementKey: "feature.multi_org", valueType: "boolean", enabled: true, limitValue: null },
      { entitlementKey: "limit.organizations", valueType: "quantity", enabled: true, limitValue: 5 },
      // agentdesk (AD-19): agent runs and Workers AI tokens per calendar month (UTC).
      { entitlementKey: "limit.agent_runs_monthly", valueType: "quantity", enabled: true, limitValue: 50_000 },
      { entitlementKey: "limit.ai_tokens_monthly", valueType: "quantity", enabled: true, limitValue: 200_000_000 },
      // agentdesk-agent-datastore (DS-3): per-agent datastore limits; writes per org a month.
      { entitlementKey: "limit.datastore_item_bytes", valueType: "quantity", enabled: true, limitValue: 262_144 },
      { entitlementKey: "limit.datastore_agent_bytes", valueType: "quantity", enabled: true, limitValue: 1_073_741_824 },
      { entitlementKey: "limit.datastore_agent_items", valueType: "quantity", enabled: true, limitValue: 1_000_000 },
      { entitlementKey: "limit.datastore_stores", valueType: "quantity", enabled: true, limitValue: 200 },
      { entitlementKey: "limit.datastore_writes_monthly", valueType: "quantity", enabled: true, limitValue: 20_000_000 },
      // agentdesk-agent-jobs (JB-4): jobs per agent, the shortest schedule gap, fires per org a month, agent runs (design §8).
      { entitlementKey: "limit.jobs_per_agent", valueType: "quantity", enabled: true, limitValue: 100 },
      { entitlementKey: "limit.job_min_interval_minutes", valueType: "quantity", enabled: true, limitValue: 1 },
      { entitlementKey: "limit.job_fires_monthly", valueType: "quantity", enabled: true, limitValue: 500_000 },
      { entitlementKey: "limit.job_agent_runs", valueType: "boolean", enabled: true, limitValue: null },
    ],
  },
  {
    id: "plan_enterprise",
    code: "enterprise",
    name: "Enterprise",
    description: "Unlimited scale with custom terms. Contact sales.",
    billingInterval: "none",
    priceAmountCents: 0,
    priceCurrency: "usd",
    entitlements: [
      { entitlementKey: "limit.projects", valueType: "quantity", enabled: true, limitValue: null },
      { entitlementKey: "limit.environments", valueType: "quantity", enabled: true, limitValue: null },
      { entitlementKey: "limit.members", valueType: "quantity", enabled: true, limitValue: null },
      { entitlementKey: "feature.custom_domains", valueType: "boolean", enabled: true, limitValue: null },
      { entitlementKey: "feature.multi_org", valueType: "boolean", enabled: true, limitValue: null },
      { entitlementKey: "limit.organizations", valueType: "quantity", enabled: true, limitValue: null },
      // agentdesk (AD-19): agent runs and Workers AI tokens per calendar month (UTC).
      { entitlementKey: "limit.agent_runs_monthly", valueType: "quantity", enabled: true, limitValue: null },
      { entitlementKey: "limit.ai_tokens_monthly", valueType: "quantity", enabled: true, limitValue: null },
      // agentdesk-agent-datastore (DS-3): per-agent datastore limits; writes per org a month.
      { entitlementKey: "limit.datastore_item_bytes", valueType: "quantity", enabled: true, limitValue: 1_048_576 },
      { entitlementKey: "limit.datastore_agent_bytes", valueType: "quantity", enabled: true, limitValue: null },
      { entitlementKey: "limit.datastore_agent_items", valueType: "quantity", enabled: true, limitValue: null },
      { entitlementKey: "limit.datastore_stores", valueType: "quantity", enabled: true, limitValue: null },
      { entitlementKey: "limit.datastore_writes_monthly", valueType: "quantity", enabled: true, limitValue: null },
      // agentdesk-agent-jobs (JB-4): jobs per agent, the shortest schedule gap, fires per org a month, agent runs (design §8).
      { entitlementKey: "limit.jobs_per_agent", valueType: "quantity", enabled: true, limitValue: null },
      { entitlementKey: "limit.job_min_interval_minutes", valueType: "quantity", enabled: true, limitValue: 1 },
      { entitlementKey: "limit.job_fires_monthly", valueType: "quantity", enabled: true, limitValue: null },
      { entitlementKey: "limit.job_agent_runs", valueType: "boolean", enabled: true, limitValue: null },
    ],
  },
];

/** Look up a plan definition by its machine code. */
export function getPlanDefinition(code: string): PlanDefinition | null {
  return PLAN_CATALOG.find((p) => p.code === code) ?? null;
}

/** Look up a plan definition by its row id (e.g. "plan_pro"). */
export function getPlanById(planId: string): PlanDefinition | null {
  return PLAN_CATALOG.find((p) => p.id === planId) ?? null;
}

/** Whether a code names a known catalog plan. */
export function isKnownPlanCode(code: string): boolean {
  return PLAN_CATALOG.some((p) => p.code === code);
}
