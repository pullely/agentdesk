import { jest } from "@jest/globals";
import type { DatabaseSync } from "node:sqlite";
import worker from "@agent-runtime-worker/index";
import { AgentStore } from "@agent-runtime-worker/agent-store";
import { clearRuntimeDatastoreCaches } from "@agent-runtime-worker/datastore";
import { compileGrants, loadBot, runTurn } from "@agent-runtime-worker/engine";
import type { Env } from "@agent-runtime-worker/env";
import { createAgentsRepository } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import { d1Over, migratedDatabase } from "./sqlite-d1";
import { fakeState } from "./fake-do";

// agentdesk-agent-datastore DS-4: the store built-ins. A scripted model
// stores a value in one thread and recalls it in another, through the real
// AgentStore on node:sqlite; ungranted tools are not offered; ask-first
// pauses; values come back inside <untrusted>; MCP tools.use never shows them.

const ORG = "aaaaaaaa-0000-4000-8000-000000000001";
const PRJ = "cccccccc-0000-4000-8000-000000000003";
const text = (c: unknown): string => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p: any) => (typeof p === "string" ? p : p?.text ?? p?.output?.value ?? JSON.stringify(p?.output ?? ""))).join("") : "");

/** "remember that X is Y" → storePut(notes, X, Y); "when is X?" → storeGet(notes, X); after a tool → "Tool said: …". */
function memoryAI() {
  const calls: { tools: string[] }[] = [];
  return {
    calls,
    async run(_m: string, inputs: any) {
      const messages: any[] = inputs?.messages ?? [];
      const tools: string[] = (inputs?.tools ?? []).map((t: any) => t?.function?.name ?? t?.name);
      calls.push({ tools });
      const last = messages[messages.length - 1] ?? {};
      const usage = { prompt_tokens: 1, completion_tokens: 1 };
      if (last.role === "tool") return { choices: [{ message: { role: "assistant", content: `Tool said: ${text(last.content)}` }, finish_reason: "stop" }], usage };
      const user = text([...messages].reverse().find((m) => m.role === "user")?.content);
      const call = (name: string, args: unknown) => ({
        choices: [{ message: { role: "assistant", content: "", tool_calls: [{ id: `c${calls.length}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: "tool_calls" }],
        usage,
      });
      const put = /remember that the (\w+) is on (\w+)/i.exec(user);
      if (put && tools.includes("storePut")) return call("storePut", { store: "notes", key: put[1]!.toLowerCase(), value: { day: put[2] } });
      const get = /when is the (\w+)/i.exec(user);
      if (get && tools.includes("storeGet")) return call("storeGet", { store: "notes", key: get[1]!.toLowerCase() });
      return { choices: [{ message: { role: "assistant", content: `Echo: ${user}` }, finish_reason: "stop" }], usage };
    },
  };
}

async function setup(grants: Array<{ toolName: string; mode: "allow" | "approve" | "deny" }>, opts: { publish?: boolean } = {}) {
  clearRuntimeDatastoreCaches();
  const db: DatabaseSync = migratedDatabase();
  db.prepare("INSERT INTO projects_projects (id, org_id, name, slug, slug_lower) VALUES (?, ?, ?, ?, ?)").run(PRJ, ORG, "Ops bot", "ops", "ops");
  const platformDb = d1Over(db) as unknown as D1Database;
  const repo = createAgentsRepository(createSqlExecutor(platformDb as never));
  await repo.updateDraft(ORG, PRJ, { systemPrompt: "You are {{bot_name}}.", params: { maxSteps: 4 } }, null);
  await repo.replaceGrants(ORG, PRJ, grants.map((g) => ({ serverId: "builtin", ...g })), null);
  if (opts.publish) await repo.publishDraft(ORG, PRJ, await repo.listGrants(ORG, PRJ));
  const objects = new Map<string, AgentStore>();
  const ai = memoryAI();
  const env: Env = {
    ENVIRONMENT: "stage",
    PLATFORM_DB: platformDb,
    AI: ai as unknown as Ai,
    AGENT_STORE: {
      idFromName: (name: string) => name,
      get: (name: string) => {
        if (!objects.has(name)) objects.set(name, new AgentStore(fakeState().state as never, { ENVIRONMENT: "test", PLATFORM_DB: platformDb } as Env));
        const obj = objects.get(name)!;
        return { fetch: (url: string, init: RequestInit) => obj.fetch(new Request(url, init)) };
      },
    } as unknown as DurableObjectNamespace,
  };
  const turn = async (msg: string, extra: { pauseOnApproval?: boolean } = {}) => {
    const bot = (await loadBot(repo, ORG, PRJ, { kind: "draft" }))!;
    return runTurn(env, bot, { orgId: ORG, projectId: PRJ, env: "stage", source: "playground", messages: [{ role: "user", content: msg }], ...extra });
  };
  const item = (key: string) =>
    objects.get(`${ORG}:${PRJ}`) && ((objects.get(`${ORG}:${PRJ}`) as any).sql.exec("SELECT * FROM items WHERE store = 'notes' AND key = ?", key).toArray()[0] as any);
  return { db, env, ai, repo, turn, item, objects };
}

describe("the store built-ins (DS-4)", () => {
  afterEach(() => jest.restoreAllMocks());

  it("are not offered until granted, and never by a wildcard grant", async () => {
    const t = await setup([{ toolName: "throwDice", mode: "allow" }]);
    await t.turn("remember that the release is on Friday");
    expect(t.ai.calls[0]!.tools).toEqual(["throwDice"]);
    expect(compileGrants([{ serverId: "builtin", toolName: "*", mode: "allow" } as never]).builtinGranted).not.toContain("storeGet");
    expect(t.objects.size).toBe(0);
  });

  it("remember in one thread, recall in another: written as run:<id>, read back inside <untrusted>", async () => {
    const t = await setup([
      { toolName: "storePut", mode: "allow" },
      { toolName: "storeGet", mode: "allow" },
    ]);
    const first = await t.turn("remember that the release is on Friday");
    expect(first.status).toBe("completed");
    expect(first.steps.find((s) => s.kind === "tool")?.tool).toBe("storePut");
    const row = t.item("release");
    expect(JSON.parse(row.value)).toEqual({ day: "Friday" });
    expect(row.updated_by).toBe(`run:${first.runId}`);
    // The catalog row came first (design §11).
    expect(t.db.prepare("SELECT name, created_by FROM agent_stores WHERE project_id = ?").all(PRJ)).toEqual([{ name: "notes", created_by: null }]);

    // A new thread: nothing in its messages but the question.
    const second = await t.turn("when is the release?");
    expect(second.steps.find((s) => s.kind === "tool")?.tool).toBe("storeGet");
    expect(second.reply).toContain("Friday");
    expect(second.reply).toMatch(/<untrusted>[\s\S]*Friday[\s\S]*<\/untrusted>/);
    // The metadata sits outside the wrapper.
    expect(second.reply).toMatch(/"version":1/);
  });

  it("ask-first pauses before the write and writes nothing", async () => {
    const t = await setup([{ toolName: "storePut", mode: "approve" }]);
    const r = await t.turn("remember that the release is on Friday", { pauseOnApproval: true });
    expect(r.status).toBe("suspended");
    expect(r.pending.map((p) => p.toolName)).toEqual(["storePut"]);
    expect(t.item("release")).toBeFalsy();
  });

  it("a write over the org's monthly quota is refused to the model, not thrown", async () => {
    const t = await setup([{ toolName: "storePut", mode: "allow" }]);
    t.db
      .prepare("INSERT INTO billing_entitlements (id, org_id, entitlement_key, value_type, enabled, limit_value) VALUES ('e1', ?, 'limit.datastore_writes_monthly', 'quantity', 1, 0)")
      .run(ORG);
    const r = await t.turn("remember that the release is on Friday");
    expect(r.status).toBe("completed");
    expect(r.reply).toContain("quota_exceeded");
    expect(t.item("release")).toBeFalsy();
  });

  it("MCP tools.use never shows or runs them", async () => {
    const t = await setup(
      [
        { toolName: "storeGet", mode: "allow" },
        { toolName: "throwDice", mode: "allow" },
      ],
      { publish: true },
    );
    const post = (path: string, body: unknown) =>
      worker.fetch(new Request(`https://runtime.internal${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), t.env);
    const list = (await (await post("/internal/mcp/tools", { orgId: ORG, projectId: PRJ })).json()) as any;
    expect(list.data.tools.map((x: any) => x.name)).toEqual(["throwDice"]);
    const run = await post("/internal/mcp/tool", { orgId: ORG, projectId: PRJ, tool: "storeGet", arguments: { store: "notes", key: "release" } });
    expect(run.status).toBe(404);
  });
});
