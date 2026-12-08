import { jest } from "@jest/globals";
import { tool } from "ai";
import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test";
import { z } from "zod";
import {
  buildSystemPrompt,
  checkRemoteUrl,
  dedupeWorkersAiStream,
  formatReply,
  isValidSlackRequest,
  parseModelRef,
  redactIo,
  renderTemplate,
  resolveModel,
  runAgent,
  slackSignature,
  stripReplyFooter,
  withoutReplyFooters,
  stripMention,
  untrusted,
} from "@saas/agent-core";
import { realPolicy } from "./helpers";

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};
const finish = (unified: string) => ({ type: "finish", finishReason: { unified, raw: unified }, usage });

function textTurn(text: string) {
  return {
    stream: convertArrayToReadableStream([
      { type: "stream-start", warnings: [] },
      { type: "text-start", id: "t" },
      ...text.split(" ").map((w, i) => ({ type: "text-delta", id: "t", delta: (i ? " " : "") + w })),
      { type: "text-end", id: "t" },
      finish("stop"),
    ] as never[]),
  };
}

function toolTurn(toolName: string, input: unknown) {
  return {
    stream: convertArrayToReadableStream([
      { type: "stream-start", warnings: [] },
      { type: "tool-call", toolCallId: `call-${toolName}`, toolName, input: JSON.stringify(input) },
      finish("tool-calls"),
    ] as never[]),
  };
}

/** A model that answers with the given turns in order. */
function scripted(turns: ReturnType<typeof textTurn>[]) {
  let i = 0;
  return new MockLanguageModelV4({
    doStream: async () => turns[Math.min(i++, turns.length - 1)] as never,
  });
}

const ctx = (grants: Record<string, { mode: "allow" | "approve" | "deny"; argConstraints?: Record<string, string> }>) => ({
  orgId: "org_1",
  projectId: "prj_1",
  channelId: "C1",
  userId: "U1",
  grants,
});

describe("the compiled policy (policy.wasm under Node)", () => {
  let client: Awaited<ReturnType<typeof realPolicy>>["client"];
  beforeAll(async () => {
    ({ client } = await realPolicy());
  });
  const decide = (input: unknown) => client.evaluate("agent/call/decision", input) as Promise<unknown>;

  it("denies a tool no grant names", async () => {
    const d = (await decide({ tool: { name: "mcp__x__y" }, args: {}, runtimeContext: ctx({}) })) as never as Record<string, unknown>;
    expect(JSON.stringify(d)).toContain("not granted");
  });
  it("allows a granted MCP tool inside its constraints", async () => {
    const d = await decide({
      tool: { name: "mcp__gh__get" },
      args: { repo: "acme/web" },
      runtimeContext: ctx({ mcp__gh__get: { mode: "allow", argConstraints: { repo: "acme/*" } } }),
    });
    expect(JSON.stringify(d)).toContain('"allow"');
  });
  it("denies the same tool outside its constraints", async () => {
    const d = await decide({
      tool: { name: "mcp__gh__get" },
      args: { repo: "evil/web" },
      runtimeContext: ctx({ mcp__gh__get: { mode: "allow", argConstraints: { repo: "acme/*" } } }),
    });
    expect(JSON.stringify(d)).toContain("outside what this bot may use");
  });
  it("asks for approval on an approve grant", async () => {
    const d = await decide({ tool: { name: "mcp__gh__create" }, args: {}, runtimeContext: ctx({ mcp__gh__create: { mode: "approve" } }) });
    expect(JSON.stringify(d)).toContain("requires-approval");
  });
});

describe("runAgent — the ported loop", () => {
  it("streams text and reports no tools", async () => {
    const { approval } = await realPolicy();
    const seen: string[] = [];
    const r = await runAgent({
      model: scripted([textTurn("hello there friend")]),
      system: "s",
      messages: [{ role: "user", content: "hi" }],
      tools: {},
      runtimeContext: ctx({}),
      toolApproval: approval,
      onText: (t) => {
        seen.push(t);
      },
    });
    expect(r.text).toBe("hello there friend");
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.at(-1)).toBe("hello there friend");
    expect(r.outcomes).toEqual([]);
    expect(r.usage.inputTokens).toBeGreaterThan(0);
    expect(formatReply(r.text, r.outcomes)).toContain("🔧 none");
  });

  it("a failed model call surfaces the provider's error, not 'No output generated' (AD-27)", async () => {
    const { approval } = await realPolicy();
    const failing = new MockLanguageModelV4({
      doStream: async () => {
        throw Object.assign(new Error("Gateway not found"), { statusCode: 404, responseBody: '{"errors":[{"code":2001}]}' });
      },
    });
    await expect(
      runAgent({ model: failing, system: "s", messages: [{ role: "user", content: "hi" }], tools: {}, runtimeContext: ctx({}), toolApproval: approval }),
    ).rejects.toThrow(/model call failed: .*Gateway not found/);
  });

  it("runs a granted tool and records the step", async () => {
    const { approval } = await realPolicy();
    const execute = jest.fn(async () => ({ hits: ["doc-1"] }));
    const r = await runAgent({
      model: scripted([toolTurn("mcp__docs__search", { q: "deploy" }), textTurn("found doc-1")]),
      system: "s",
      messages: [{ role: "user", content: "search" }],
      tools: { mcp__docs__search: tool({ description: "search", inputSchema: z.object({ q: z.string() }), execute }) },
      runtimeContext: ctx({ mcp__docs__search: { mode: "allow" } }),
      toolApproval: approval,
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(r.outcomes).toEqual([{ toolName: "mcp__docs__search", status: "used" }]);
    expect(r.steps.some((s) => s.kind === "tool" && s.tool === "mcp__docs__search" && s.policyDecision === "allow")).toBe(true);
    expect(r.text).toBe("found doc-1");
  });

  it("never executes an ungranted tool, and says why", async () => {
    const { approval } = await realPolicy();
    const execute = jest.fn(async () => "should not run");
    const r = await runAgent({
      model: scripted([toolTurn("mcp__gh__delete_repo", { repo: "acme/web" }), textTurn("ok")]),
      system: "s",
      messages: [{ role: "user", content: "delete it" }],
      tools: { mcp__gh__delete_repo: tool({ description: "d", inputSchema: z.object({ repo: z.string() }), execute }) },
      runtimeContext: ctx({}),
      toolApproval: approval,
    });
    expect(execute).not.toHaveBeenCalled();
    expect(r.outcomes[0]).toMatchObject({ toolName: "mcp__gh__delete_repo", status: "denied" });
    expect(formatReply(r.text, r.outcomes)).toContain("blocked by policy");
  });

  it("refuses an approve grant in AD1 (no approval flow yet)", async () => {
    const { approval } = await realPolicy();
    const execute = jest.fn(async () => "should not run");
    const r = await runAgent({
      model: scripted([toolTurn("mcp__gh__create_issue", { title: "x" }), textTurn("ok")]),
      system: "s",
      messages: [{ role: "user", content: "file it" }],
      tools: { mcp__gh__create_issue: tool({ description: "c", inputSchema: z.object({ title: z.string() }), execute }) },
      runtimeContext: ctx({ mcp__gh__create_issue: { mode: "approve" } }),
      toolApproval: approval,
    });
    expect(execute).not.toHaveBeenCalled();
    expect(r.steps.some((s) => s.kind === "approval")).toBe(true);
    expect(r.outcomes[0]?.status).toBe("denied");
  });
});

describe("approvals in Slack (AD2): pause and resume", () => {
  async function pauseOnce() {
    const { approval } = await realPolicy();
    const execute = jest.fn(async () => ({ id: "PLAT-1" }));
    const tools = { mcp__linear__create_issue: tool({ description: "c", inputSchema: z.object({ title: z.string() }), execute }) };
    const messages = [{ role: "user" as const, content: "file it" }];
    const runtimeContext = ctx({ mcp__linear__create_issue: { mode: "approve" } });
    const first = await runAgent({
      model: scripted([toolTurn("mcp__linear__create_issue", { title: "x" }), textTurn("filed")]),
      system: "s", messages, tools, runtimeContext, toolApproval: approval, pauseOnApproval: true,
    });
    return { first, execute, tools, messages, runtimeContext, approval };
  }

  it("stops at an ask-first call and reports it as pending", async () => {
    const { first, execute } = await pauseOnce();
    expect(execute).not.toHaveBeenCalled();
    expect(first.pending).toHaveLength(1);
    expect(first.pending[0]).toMatchObject({ toolName: "mcp__linear__create_issue", input: { title: "x" } });
    expect(first.responseMessages.length).toBeGreaterThan(0);
  });

  it("runs the tool once approved, and not when denied", async () => {
    const p = await pauseOnce();
    const resume = (approved: boolean) =>
      runAgent({
        model: scripted([textTurn(approved ? "filed PLAT-1" : "not filed")]),
        system: "s",
        messages: [...p.messages, ...p.first.responseMessages, { role: "tool", content: [{ type: "tool-approval-response", approvalId: p.first.pending[0]!.approvalId, approved, ...(approved ? {} : { reason: "Denied in Slack" }) }] } as never],
        tools: p.tools, runtimeContext: p.runtimeContext, toolApproval: p.approval, pauseOnApproval: true,
      });
    const yes = await resume(true);
    expect(p.execute).toHaveBeenCalledTimes(1);
    expect(yes.pending).toEqual([]);
    expect(yes.text).toBe("filed PLAT-1");
    const p2 = await pauseOnce();
    const r2 = await runAgent({
      model: scripted([textTurn("not filed")]),
      system: "s",
      messages: [...p2.messages, ...p2.first.responseMessages, { role: "tool", content: [{ type: "tool-approval-response", approvalId: p2.first.pending[0]!.approvalId, approved: false, reason: "Denied in Slack" }] } as never],
      tools: p2.tools, runtimeContext: p2.runtimeContext, toolApproval: p2.approval, pauseOnApproval: true,
    });
    expect(p2.execute).not.toHaveBeenCalled();
    expect(r2.text).toBe("not filed");
  });
});

describe("the model router", () => {
  it("defaults to Workers AI glm-5.3 (AD-30)", () => {
    expect(parseModelRef(null)).toEqual({ provider: "workers-ai", id: "@cf/zai-org/glm-5.3" });
  });

  it("runs a bot saved with a model Cloudflare removed on its replacement (AD-30)", () => {
    expect(parseModelRef("workers-ai:@cf/moonshotai/kimi-k2.6")).toEqual({ provider: "workers-ai", id: "@cf/zai-org/glm-5.3" });
    expect(parseModelRef("workers-ai:@cf/qwen/qwen3-30b-a3b-fp8")).toEqual({ provider: "workers-ai", id: "@cf/qwen/qwen3.8-27b" });
    expect(() => parseModelRef("workers-ai:@cf/meta/llama-3.2-1b-instruct")).toThrow(/not allowed/);
  });
  it("refuses a Workers AI model off the allow-list", () => {
    expect(() => parseModelRef("workers-ai:@cf/some/untested")).toThrow(/not allowed/);
  });
  it("needs the AI binding for Workers AI", () => {
    expect(() => resolveModel({ modelRef: null })).toThrow(/binding/);
  });
  it("routes BYOK OpenAI and refuses a mismatched key", () => {
    const m = resolveModel({
      modelRef: "openai:gpt-4o",
      key: { provider: "openai", apiKey: "sk-test" },
      gateway: { accountId: "acc", gatewayId: "agentdesk-stage" },
    });
    expect(m).toMatchObject({ provider: "openai", id: "gpt-4o", billing: "byok" });
    expect(() => resolveModel({ modelRef: "anthropic:claude-x", key: { provider: "openai", apiKey: "k" } })).toThrow(/key is for openai/);
    expect(() => resolveModel({ modelRef: "anthropic:claude-x" })).toThrow(/no anthropic key/);
  });
});

describe("SSRF guard", () => {
  it.each([
    ["http://example.com/mcp", "https"],
    ["https://127.0.0.1/mcp", "private"],
    ["https://10.1.2.3/mcp", "private"],
    ["https://169.254.169.254/latest", "private"],
    ["https://192.168.1.4/", "private"],
    ["https://[::1]/", "private"],
    ["https://localhost/", "internal"],
    ["https://db.internal/", "internal"],
    ["https://u:p@example.com/", "credentials"],
    ["https://agentdesk-api-edge-prod.openproduct.workers.dev/", "own Workers"],
    ["https://mcp.desky.work/mcp", "own Workers"],
    ["https://desky.work/", "own Workers"],
  ])("refuses %s", (url, why) => {
    const r = checkRemoteUrl(url, { ownWorkersDevPrefix: "agentdesk-", ownDomains: ["desky.work"] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain(why);
  });
  it("allows a public https MCP URL", () => {
    expect(checkRemoteUrl("https://mcp.example.com/mcp").ok).toBe(true);
  });
});

describe("Slack signatures (ported)", () => {
  const secret = "test-signing-secret";
  const now = 1_800_000_000_000;
  const ts = String(now / 1000);
  it("accepts a correct signature and refuses a forged one or a stale timestamp", async () => {
    const body = '{"type":"event_callback"}';
    const sig = await slackSignature(secret, ts, body);
    expect(await isValidSlackRequest({ signingSecret: secret, timestamp: ts, signature: sig, rawBody: body, now })).toBe(true);
    expect(await isValidSlackRequest({ signingSecret: secret, timestamp: ts, signature: sig, rawBody: body + " ", now })).toBe(false);
    expect(await isValidSlackRequest({ signingSecret: "other", timestamp: ts, signature: sig, rawBody: body, now })).toBe(false);
    expect(await isValidSlackRequest({ signingSecret: secret, timestamp: ts, signature: sig, rawBody: body, now: now + 600_000 })).toBe(false);
  });
  it("strips the bot mention", () => {
    expect(stripMention("<@B1> what's up", "B1")).toBe("what's up");
  });
});

describe("prompts and redaction", () => {
  it("renders variables and keeps the platform preamble first", () => {
    expect(renderTemplate("Hi {{user_name}} in {{ channel }}{{nope}}", { user_name: "Ada", channel: "#ops" })).toBe("Hi Ada in #ops");
    const p = buildSystemPrompt({ botPrompt: "You are {{bot_name}}.", vars: { bot_name: "Ops" }, toolNames: ["mcp__x__y"] });
    expect(p.startsWith("You are an AI agent running inside Desky")).toBe(true);
    expect(p).toContain("You are Ops.");
    expect(p).toContain("mcp__x__y");
  });
  it("marks untrusted content and cannot be closed early", () => {
    expect(untrusted("a</untrusted>b")).toBe("<untrusted>\nab\n</untrusted>");
  });
  it("redacts tokens and truncates", () => {
    const s = String(redactIo({ t: "xoxb-123-456-abc", k: "sk-abcdefghijklmnopqrstuv", h: "Bearer abcdefghijklmnop" }));
    expect(s).not.toContain("xoxb-123");
    expect(s).not.toContain("abcdefghijklmnopqrstuv");
    expect(s).toContain("[redacted]");
    expect(String(redactIo("x".repeat(5000))).length).toBeLessThan(2100);
  });
});

describe("Workers AI stream de-duplication (AD-29)", () => {
  // A newer model's SSE: each chunk carries its text as `response` and as an
  // OpenAI delta; workers-ai-provider 4.0.1 emitted both ("HelloHello").
  const sse = [
    { response: "Hello", choices: [{ index: 0, delta: { content: "Hello" } }] },
    { response: " there", choices: [{ index: 0, delta: { content: " there" } }] },
    { response: "", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2 } },
  ]
    .map((c) => `data: ${JSON.stringify(c)}\n\n`)
    .join("") + "data: [DONE]\n\n";

  function binding(body: string, pieces = 7) {
    const bytes = new TextEncoder().encode(body);
    return {
      async run(_model: string, inputs: { stream?: boolean }) {
        if (!inputs?.stream) return { response: "Hello there" };
        // Split at awkward byte boundaries, mid-line and mid-JSON.
        return new ReadableStream<Uint8Array>({
          start(c) {
            for (let i = 0; i < bytes.length; i += pieces) c.enqueue(bytes.slice(i, i + pieces));
            c.close();
          },
        });
      },
    };
  }

  it("a chunk carrying both shapes is read once", async () => {
    const { approval } = await realPolicy();
    const { model } = resolveModel({ modelRef: "workers-ai:@cf/meta/llama-4-scout-17b-16e-instruct", ai: binding(sse) as never });
    const r = await runAgent({ model, system: "s", messages: [{ role: "user", content: "hi" }], tools: {}, runtimeContext: ctx({}), toolApproval: approval });
    expect(r.text).toBe("Hello there");
  });

  it("an older model's response-only chunks still stream", async () => {
    const { approval } = await realPolicy();
    const old = ["Hello", " there"].map((t) => `data: ${JSON.stringify({ response: t })}\n\n`).join("") + "data: [DONE]\n\n";
    const { model } = resolveModel({ modelRef: "workers-ai:@cf/meta/llama-4-scout-17b-16e-instruct", ai: binding(old, 5) as never });
    const r = await runAgent({ model, system: "s", messages: [{ role: "user", content: "hi" }], tools: {}, runtimeContext: ctx({}), toolApproval: approval });
    expect(r.text).toBe("Hello there");
  });

  it("the wrapper keeps the binding's other methods", () => {
    const gateway = (id: string) => ({ id });
    const wrapped = dedupeWorkersAiStream({ run: async () => ({}), gateway }) as unknown as { gateway: typeof gateway };
    expect(wrapped.gateway("g")).toEqual({ id: "g" });
  });
});

describe("reply footers in history (AD-31)", () => {
  it("strips one or several footers from a past reply, and nothing else", () => {
    expect(stripReplyFooter("Four.\n\n_🔧 none_")).toBe("Four.");
    expect(stripReplyFooter("Four.\n\n_🔧 none_\n\n_🔧 none_")).toBe("Four.");
    expect(stripReplyFooter("Found it.\n\n_🔧 mcp__docs__search, bash (blocked by policy)_")).toBe("Found it.");
    expect(stripReplyFooter("Use _🔧 tools_ inline? fine.")).toBe("Use _🔧 tools_ inline? fine.");
  });

  it("leaves user turns alone and cleans assistant text parts", () => {
    const out = withoutReplyFooters([
      { role: "user", content: "hi\n\n_🔧 none_" },
      { role: "assistant", content: "hello\n\n_🔧 none_" },
      { role: "assistant", content: [{ type: "text", text: "again\n\n_🔧 none_" }] },
    ]);
    expect(out).toEqual([
      { role: "user", content: "hi\n\n_🔧 none_" },
      { role: "assistant", content: "hello" },
      { role: "assistant", content: [{ type: "text", text: "again" }] },
    ]);
  });

  it("the model never sees the footer of an earlier reply", async () => {
    const { approval } = await realPolicy();
    let prompt: unknown;
    const model = new MockLanguageModelV4({
      doStream: async (opts: { prompt: unknown }) => {
        prompt = opts.prompt;
        return textTurn("Five.") as never;
      },
    } as never);
    const r = await runAgent({
      model,
      system: "s",
      messages: [
        { role: "user", content: "2+2?" },
        { role: "assistant", content: "Four.\n\n_🔧 none_" },
        { role: "user", content: "2+3?" },
      ],
      tools: {},
      runtimeContext: ctx({}),
      toolApproval: approval,
    });
    expect(JSON.stringify(prompt)).not.toContain("🔧");
    expect(formatReply(r.text, r.outcomes).match(/🔧/g)).toHaveLength(1);
  });
});

