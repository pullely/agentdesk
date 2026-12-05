import {
  DEFAULT_MODEL,
  bindingLabel,
  currentModel,
  draftChanges,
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
