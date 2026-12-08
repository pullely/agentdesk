import { approvalChange, canAllow, capabilityMode, consentBody, editedViaClient, MCP_CAPS } from "@web-console-next/components/agents/builder-mcp";

// agentdesk AD-39: the console side of building agents over MCP.

describe("building agents over MCP in the console (AD-39)", () => {
  it("the consent page sends builder only when it is ticked", () => {
    expect(consentBody(new Set(["prj_a"]), false, false)).toEqual({ approve: true, agents: ["prj_a"], allAgents: false });
    expect("builder" in consentBody([], false, false)).toBe(false);
    expect(consentBody([], false, true)).toEqual({ approve: true, agents: [], allAgents: false, builder: true });
  });

  it("allows a builder-only connection, and nothing with nothing ticked", () => {
    expect(canAllow(0, false, false)).toBe(false);
    expect(canAllow(0, false, true)).toBe(true);
    expect(canAllow(1, false, false)).toBe(true);
    expect(canAllow(0, true, false)).toBe(true);
  });

  it("shows a builder approval as its change, and other calls as before", () => {
    expect(approvalChange("builder_tools_set", { agent: "prj_a", tools: [], change: ["+ search (brokecrm): allow", "- writeFile (built-in)"] })).toEqual(["+ search (brokecrm): allow", "- writeFile (built-in)"]);
    expect(approvalChange("builder_channels_set", { agent: "prj_a" })).toEqual([]);
    expect(approvalChange("message_post", { channel: "C1", text: "hi" })).toBeNull();
  });

  it("offers the three job radios with their defaults (JB-7)", () => {
    expect(MCP_CAPS.filter((c) => c.key.startsWith("jobs.")).map((c) => [c.key, c.label, c.default])).toEqual([
      ["jobs.read", "Read jobs", "allow"],
      ["jobs.write", "Change jobs", "approve"],
      ["jobs.run", "Run jobs now", "approve"],
    ]);
    expect(MCP_CAPS.find((c) => c.key === "jobs.write")!.hint).toMatch(/secret always asks first/);
    expect(capabilityMode({}, "jobs.run")).toBe("approve");
  });

  it("shows a job request as its change lines, never the sealed secret's reference (JB-7)", () => {
    expect(approvalChange("job_create", { name: "standup", change: ["+ new job “standup”", "action: POST hooks.example.com"] })).toEqual(["+ new job “standup”", "action: POST hooks.example.com"]);
    expect(approvalChange("job_secret_set", { job: "job_1", name: "API_TOKEN", secret_ref: "sec_1", change: ["set secret API_TOKEN on job “standup”"] })).toEqual(["set secret API_TOKEN on job “standup”"]);
  });

  it("names the client that last edited a draft over MCP", () => {
    expect(editedViaClient("mcp:Claude")).toBe("Claude");
    expect(editedViaClient(null)).toBeNull();
    expect(editedViaClient(undefined)).toBeNull();
  });
});
