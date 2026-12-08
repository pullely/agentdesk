import { PLAN_CATALOG } from "@billing-worker/plan-catalog";

// agentdesk-agent-jobs JB-12 (design §8): a job that runs the agent is a
// paid feature. limit.job_agent_runs is off on free and on from pro up;
// bots-worker refuses the agent action on a plan without it, naming it.

const entitlement = (code: string) => PLAN_CATALOG.find((p) => p.code === code)!.entitlements.find((e) => e.entitlementKey === "limit.job_agent_runs");

describe("limit.job_agent_runs", () => {
  it("is off on free and on for pro, business and enterprise", () => {
    expect(entitlement("free")).toMatchObject({ valueType: "boolean", enabled: false });
    for (const code of ["pro", "business", "enterprise"]) expect(entitlement(code)).toMatchObject({ valueType: "boolean", enabled: true });
  });
});
