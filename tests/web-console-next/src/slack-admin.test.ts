import { linkTicket, managementView, reviewTarget } from "@web-console-next/components/agents/slack-admin";

// agentdesk-slack-relay SR-2: what the Slack card says.

const base = { managementChannel: null, needsReinstall: false, isAdmin: true, links: [] };

describe("managementView (SR-2)", () => {
  it("names the channel when there is one", () => {
    const v = managementView({ ...base, managementChannel: { teamId: "T1", channelId: "G1", name: "agentdesk-admins", createdByApp: true, updatedAt: "" } });
    expect(v).toMatchObject({ channel: "Admin requests go to #agentdesk-admins (private).", action: null });
  });
  it("asks for a reinstall when the scope is missing, and offers admins to create it otherwise", () => {
    expect(managementView({ ...base, needsReinstall: true }).action).toBe("reinstall");
    expect(managementView(base).action).toBe("create");
    expect(managementView({ ...base, isAdmin: false }).action).toBeNull();
  });
  it("says whether your own Slack account is linked", () => {
    expect(managementView(base).mine).toMatch(/not linked.*\/agent link/);
    expect(managementView({ ...base, links: [{ teamId: "T1", slackUserId: "U1", person: "usr_1", linkedAt: "", you: true }] }).mine).toBe("Your Slack account (U1) is linked.");
  });
});

describe("linkTicket (SR-2)", () => {
  it("accepts only the shape agentdesk issues", () => {
    expect(linkTicket(`slk_${"a".repeat(48)}`)).toBe(`slk_${"a".repeat(48)}`);
    expect(linkTicket("slk_x")).toBeNull();
    expect(linkTicket(null)).toBeNull();
  });
});

describe("reviewTarget (SR-3)", () => {
  const orgs = [{ id: "org_1", slug: "acme" }];
  const agent = `prj_${"c".repeat(32)}`;
  it("opens the agent's MCP tab in the org the card belongs to", () => {
    expect(reviewTarget(orgs, "org_1", agent)).toBe(`/orgs/acme/agents/${agent}?tab=mcp`);
  });
  it("sends a request with no agent yet to Connections", () => {
    expect(reviewTarget(orgs, "org_1", null)).toBe("/orgs/acme/connections");
  });
  it("goes nowhere for an org you are not in, or a malformed agent", () => {
    expect(reviewTarget(orgs, "org_2", agent)).toBeNull();
    expect(reviewTarget(orgs, "org_1", "prj_../x")).toBeNull();
  });
});
