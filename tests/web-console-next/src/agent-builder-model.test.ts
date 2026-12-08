import {
  DEFAULT_MODEL,
  bindingLabel,
  currentModel,
  draftChanges,
  formatMs,
  runDurationMs,
  runVersion,
  runWhere,
  toolCalls,
  waterfall,
  grantCounts,
  modelChoices,
  modelLabel,
  sectionsDone,
  toolCatalog,
  toolMode,
  variablesUsed,
  withToolMode,
} from "@web-console-next/components/agents/builder/model";

// CR-5 (agentdesk-console-redesign design §5): the builder's pure model.

const v = (over: Record<string, unknown> = {}) =>
  ({ systemPrompt: "Be brief.", modelRef: "workers-ai:@cf/zai-org/glm-5.3", params: { temperature: 0.3, maxSteps: 8 }, toolGrants: [], ...over }) as never;

describe("models", () => {
  it("offers Workers AI always and a provider only with a valid key", () => {
    expect(modelChoices([]).every((c) => !c.byok)).toBe(true);
    const withKeys = modelChoices([
      { provider: "openai", status: "valid" },
      { provider: "anthropic", status: "invalid" },
    ] as never);
    expect(withKeys.some((c) => c.ref === "openai:gpt-4o")).toBe(true);
    expect(withKeys.some((c) => c.ref.startsWith("anthropic:"))).toBe(false);
  });
  it("moves a retired model to its replacement and defaults an empty one", () => {
    expect(currentModel("workers-ai:@cf/moonshotai/kimi-k2.6")).toBe("workers-ai:@cf/zai-org/glm-5.3");
    expect(currentModel(null)).toBe(DEFAULT_MODEL);
    expect(modelLabel("workers-ai:@cf/zai-org/glm-5.3")).toBe("Workers AI · glm-5.3");
    expect(modelLabel("anthropic:claude-haiku-5-5")).toBe("Anthropic · claude-haiku-5-5");
  });
});

describe("tool modes", () => {
  const grants = [
    { serverId: "builtin", toolName: "searchWeb", mode: "allow" as const },
    { serverId: "mcs_1", toolName: "create_issue", mode: "approve" as const, argConstraints: { repo: "a/b" } },
  ];
  it("reads deny and no grant as Off", () => {
    expect(toolMode("deny")).toBe("off");
    expect(toolMode(undefined)).toBe("off");
    expect(toolMode("approve")).toBe("approve");
  });
  it("updates a grant in place and keeps its constraints", () => {
    const next = withToolMode(grants, "mcs_1", "create_issue", "allow");
    expect(next).toEqual([grants[0], { ...grants[1], mode: "allow" }]);
  });
  it("adds a new tool at the end and Off removes it", () => {
    expect(withToolMode(grants, "builtin", "bash", "approve")).toHaveLength(3);
    expect(withToolMode(grants, "builtin", "searchWeb", "off")).toEqual([grants[1]]);
  });
  it("counts allowed and ask-first grants", () => {
    expect(grantCounts(grants)).toEqual({ allow: 1, approve: 1 });
  });
  it("lists built-ins first, then connectors with tools that are not disabled", () => {
    const cat = toolCatalog([
      { id: "mcs_1", name: "GitHub", status: "active", tools: [{ name: "create_issue", description: "" }] },
      { id: "mcs_2", name: "Old", status: "disabled", tools: [{ name: "x", description: "" }] },
      { id: "mcs_3", name: "Empty", status: "active", tools: [] },
    ] as never);
    expect(cat.map((g) => g.name)).toEqual(["Built-in", "GitHub"]);
  });
  it("offers the five store tools with a hint (DS-4)", () => {
    const builtin = toolCatalog([])[0]!.tools;
    const store = builtin.filter((t) => t.name.startsWith("store"));
    expect(store.map((t) => t.name)).toEqual(["storeGet", "storePut", "storeUpdate", "storeDelete", "storeList"]);
    expect(store.every((t) => t.description.length > 0)).toBe(true);
  });
});

describe("draftChanges", () => {
  it("is empty with no draft, and when the draft matches the live version", () => {
    expect(draftChanges(v(), null, [])).toEqual([]);
    expect(draftChanges(v(), v(), [])).toEqual([]);
  });
  it("ignores key order in settings", () => {
    expect(draftChanges(v({ params: { maxSteps: 8, temperature: 0.3 } }), v(), [])).toEqual([]);
  });
  it("lists instructions, model, settings and tools that differ", () => {
    const rows = draftChanges(v(), v({ systemPrompt: "Be kind.", modelRef: "workers-ai:@cf/qwen/qwen3.8-27b", params: { temperature: 0.5, maxSteps: 8 } }), [
      { serverId: "builtin", toolName: "bash", mode: "approve" },
    ]);
    expect(rows.map((r) => r.what)).toEqual(["Instructions", "Model", "Settings", "Tools"]);
    expect(rows[1]).toEqual({ what: "Model", before: "Workers AI · glm-5.3", after: "Workers AI · qwen3.8-27b" });
    expect(rows[2]!.after).toBe("temperature 0.5 · 8 steps");
    expect(rows[3]).toEqual({ what: "Tools", before: "none", after: "bash: ask first" });
  });
  it("skips tools until the grants have loaded", () => {
    expect(draftChanges(v(), v(), null)).toEqual([]);
  });
  it("counts everything as a change when never published", () => {
    expect(draftChanges(null, v(), []).map((r) => r.what)).toEqual(["Instructions", "Model", "Settings"]);
  });
});

describe("the rest", () => {
  it("labels where it answers", () => {
    expect(bindingLabel({ teamId: "T", channelId: "C1", runs: "published", trigger: "mention", commandSlug: null })).toBe("@mention in C1");
    expect(bindingLabel({ teamId: "T", channelId: "", runs: "published", trigger: "dm", commandSlug: null })).toBe("Direct messages");
    expect(bindingLabel({ teamId: "T", channelId: "", runs: "published", trigger: "command", commandSlug: "ops" })).toBe("/agent ops");
  });
  it("finds the variables an instruction uses", () => {
    expect(variablesUsed("Hi {{user_name}}, it is {{date}}.")).toEqual(["{{user_name}}", "{{date}}"]);
  });
  it("marks sections done", () => {
    expect(sectionsDone({ name: "Ops", prompt: "", modelRef: "openai:gpt-4o", byokKeyMissing: true, grants: 2, bindings: 0 })).toEqual({
      details: true,
      instructions: false,
      model: false,
      tools: true,
      answers: false,
    });
  });
});

describe("runs (CR-6)", () => {
  const run = (o: Record<string, unknown> = {}) =>
    ({ source: "slack", channelId: "C1", latencyMs: null, startedAt: "2026-12-05T10:00:00Z", finishedAt: "2026-12-05T10:00:02.500Z", status: "completed", configVersionId: "cv_2", ...o }) as never;
  it("says where a run came from", () => {
    expect(runWhere(run())).toBe("Slack · C1");
    expect(runWhere(run({ channelId: null }))).toBe("Slack · DM");
    expect(runWhere(run({ source: "playground" }))).toBe("Test pane");
    expect(runWhere(run({ source: "api" }))).toBe("API");
    expect(runWhere(run({ source: "job", channelId: "C0AGENT1" }))).toBe("Job · C0AGENT1");
    expect(runWhere(run({ source: "job", channelId: null }))).toBe("Job · silent");
  });
  it("takes the recorded latency, else finish minus start", () => {
    expect(runDurationMs(run({ latencyMs: 900 }))).toBe(900);
    expect(runDurationMs(run())).toBe(2500);
    expect(runDurationMs(run({ finishedAt: null }))).toBeNull();
    expect(formatMs(900)).toBe("900 ms");
    expect(formatMs(2500)).toBe("2.5 s");
    expect(formatMs(null)).toBe("–");
  });
  it("finds the version a run used", () => {
    expect(runVersion(run(), [{ id: "cv_2", version: 2 }])).toBe(2);
    expect(runVersion(run({ configVersionId: null }), [{ id: "cv_2", version: 2 }])).toBeNull();
  });
  it("lays steps end to end by share of time", () => {
    expect(waterfall([{ seq: 1, durationMs: 300 }, { seq: 2, durationMs: 100 }])).toEqual([
      { seq: 1, offset: 0, width: 75 },
      { seq: 2, offset: 75, width: 25 },
    ]);
    expect(waterfall([{ seq: 1, durationMs: null }, { seq: 2, durationMs: null }]).map((b) => b.width)).toEqual([50, 50]);
  });
  it("counts tool calls by policy decision", () => {
    expect(
      toolCalls([
        { kind: "llm", policyDecision: null },
        { kind: "tool", policyDecision: "allow" },
        { kind: "tool", policyDecision: "deny" },
        { kind: "approval", policyDecision: "approve" },
      ]),
    ).toEqual({ total: 3, allowed: 1, denied: 1, asked: 1 });
  });
});
