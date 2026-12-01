import { PLAN_CATALOG } from "@billing-worker/plan-catalog";
import { decideEntitlement } from "@billing-worker/handlers/check-entitlement";

// agentdesk AD-19: every plan sets the monthly agent-run and Workers AI token
// limits, rising with the tier; an org assigned `free` before the keys existed
// gets the free values.

const limit = (code: string, key: string) => PLAN_CATALOG.find((p) => p.code === code)!.entitlements.find((e) => e.entitlementKey === key)!.limitValue;

describe("agent quotas in the plan catalog", () => {
  it.each(["limit.agent_runs_monthly", "limit.ai_tokens_monthly"])("%s rises with the tier and is unlimited for enterprise", (key) => {
    const free = limit("free", key)!;
    const pro = limit("pro", key)!;
    const business = limit("business", key)!;
    expect(free).toBeGreaterThan(0);
    expect(pro).toBeGreaterThan(free);
    expect(business).toBeGreaterThan(pro);
    expect(limit("enterprise", key)).toBeNull();
  });

  it("falls back to the free values for an org with no row yet", async () => {
    const repo = { getEntitlement: async () => ({ ok: false as const, error: { kind: "not_found" as const } }) };
    for (const [key, value] of [["limit.agent_runs_monthly", 300], ["limit.ai_tokens_monthly", 1_000_000]] as const) {
      const d = await decideEntitlement(repo as never, { publicOrgId: "org_x", orgId: "x", entitlementKey: key });
      expect(d).toMatchObject({ kind: "decision", body: { allowed: true, limitValue: value } });
      expect(limit("free", key)).toBe(value);
    }
  });
});
