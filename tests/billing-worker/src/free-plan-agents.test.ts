import { PLAN_CATALOG } from "@billing-worker/plan-catalog";
import { decideEntitlement } from "@billing-worker/handlers/check-entitlement";

// agentdesk AD-47: a project is an agent, and the free plan holds 15 of them.
// The paid tiers stay above it; an org with no row yet falls back to 15 too.

const limit = (code: string, key: string) => PLAN_CATALOG.find((p) => p.code === code)!.entitlements.find((e) => e.entitlementKey === key)!.limitValue;

describe("free plan agents (limit.projects)", () => {
  it("is 15 on free and still rises with the tier", () => {
    expect(limit("free", "limit.projects")).toBe(15);
    expect(limit("pro", "limit.projects")!).toBeGreaterThan(15);
    expect(limit("business", "limit.projects")!).toBeGreaterThan(limit("pro", "limit.projects")!);
    expect(limit("enterprise", "limit.projects")).toBeNull();
  });

  it("falls back to 15 for an org with no row yet", async () => {
    const repo = { getEntitlement: async () => ({ ok: false as const, error: { kind: "not_found" as const } }) };
    const d = await decideEntitlement(repo as never, { publicOrgId: "org_x", orgId: "x", entitlementKey: "limit.projects" });
    expect(d).toMatchObject({ kind: "decision", body: { allowed: true, limitValue: 15 } });
  });
});
