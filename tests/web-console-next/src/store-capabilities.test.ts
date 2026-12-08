import { approvalChange, capabilityMode, capabilityPatch, MCP_CAPS, storeChange } from "@web-console-next/components/agents/builder-mcp";

// agentdesk-agent-datastore DS-6: the MCP tab's datastore toggles and how a
// store write waiting for approval reads in the console (design §5).

describe("the datastore over MCP in the console (DS-6)", () => {
  it("lists Read the datastore and Change the datastore with their defaults and the bookkeeping hint", () => {
    const read = MCP_CAPS.find((c) => c.key === "store.read")!;
    const write = MCP_CAPS.find((c) => c.key === "store.write")!;
    expect(read.label).toBe("Read the datastore");
    expect(write.label).toBe("Change the datastore");
    expect(write.hint).toMatch(/bookkeeping relay .* needs Allow/i);
    expect(MCP_CAPS.map((c) => c.key)).toEqual(["slack.read", "slack.post", "agent.ask", "tools.use", "store.read", "store.write", "jobs.read", "jobs.write", "jobs.run"]);
    // An agent saved before DS-5 has no rows: the toggles show the defaults.
    expect(capabilityMode({ "slack.read": "off" }, "store.read")).toBe("allow");
    expect(capabilityMode({}, "store.write")).toBe("approve");
    expect(capabilityMode(undefined, "slack.post")).toBe("approve");
    // A saved mode wins.
    expect(capabilityMode({ "store.write": "allow" }, "store.write")).toBe("allow");
  });

  it("saves one toggle as a one-key capabilities patch", () => {
    expect(capabilityPatch("store.write", "allow")).toEqual({ "store.write": "allow" });
    expect(capabilityPatch("store.read", "off")).toEqual({ "store.read": "off" });
  });

  it("renders a store approval as store, key and the value or patch", () => {
    expect(approvalChange("store_put", { store: "settings", key: "release_day", value: { day: "Friday" }, if_version: 0 })).toEqual([
      "Put settings / release_day (if at version 0)",
      '{"day":"Friday"}',
    ]);
    expect(approvalChange("store_update", { store: "counters", key: "deploys", increment: { n: 1 }, ttl_seconds: 60 })).toEqual([
      "Update counters / deploys, expires in 60 s",
      '{"increment":{"n":1}}',
    ]);
    expect(approvalChange("store_delete", { store: "settings", key: "old", if_version: 3 })).toEqual(["Delete settings / old (if at version 3)"]);
    // Long values are clipped to 1,500 characters.
    const long = storeChange("store_put", { store: "s", key: "k", value: "x".repeat(5000) })!;
    expect(long[1]!.length).toBe(1501);
    // Reads never ask; other calls keep their own rendering.
    expect(storeChange("store_get", { store: "s", key: "k" })).toBeNull();
    expect(approvalChange("message_post", { channel: "C1", text: "hi" })).toBeNull();
  });
});
