import type { DatabaseSync } from "node:sqlite";
import worker from "@agent-runtime-worker/index";
import type { Env } from "@agent-runtime-worker/env";
import { isMissingGateway } from "@agent-runtime-worker/engine";
import { createAgentsRepository } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import { d1Over, migratedDatabase } from "./sqlite-d1";

// agentdesk AD-28: AI_GATEWAY_ID names a gateway the Cloudflare account does
// not have. Workers AI answers 2001 before the model runs; the runtime then
// answers through the model directly instead of failing every run.

const ORG = "aaaaaaaa-0000-4000-8000-000000000001";
const PRJ = "cccccccc-0000-4000-8000-000000000003";

function ai(gatewayExists: boolean) {
  const calls: { gateway: unknown }[] = [];
  return {
    calls,
    async run(_model: string, _inputs: unknown, opts?: { gateway?: unknown }) {
      calls.push({ gateway: opts?.gateway ?? null });
      if (opts?.gateway && !gatewayExists) throw new Error("2001: Please configure AI Gateway in the Cloudflare dashboard");
      return { choices: [{ message: { role: "assistant", content: "hello from the model" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } };
    },
  };
}

async function playground(gatewayExists: boolean, gatewayId: string | null = "agentdesk-stage") {
  const db: DatabaseSync = migratedDatabase();
  db.prepare("INSERT INTO projects_projects (id, org_id, name, slug, slug_lower) VALUES (?, ?, ?, ?, ?)").run(PRJ, ORG, "Ops bot", "ops", "ops");
  const repo = createAgentsRepository(createSqlExecutor(d1Over(db) as never));
  await repo.updateDraft(ORG, PRJ, { systemPrompt: "You are {{bot_name}}.", params: { maxSteps: 2 } }, null);
  await repo.replaceGrants(ORG, PRJ, [], null);
  const fake = ai(gatewayExists);
  const env: Env = { ENVIRONMENT: "stage", PLATFORM_DB: d1Over(db) as unknown as D1Database, AI: fake as unknown as Ai, ...(gatewayId ? { AI_GATEWAY_ID: gatewayId } : {}) };
  const res = await worker.fetch(new Request("https://agent-runtime.internal/internal/playground", { method: "POST", body: JSON.stringify({ orgId: ORG, projectId: PRJ, messages: [{ role: "user", content: "hi" }] }) }), env);
  const body = (await res.json()) as any;
  const run = db.prepare("SELECT status, error FROM agent_runs").get() as { status: string; error: string | null };
  return { body, run, calls: fake.calls };
}

describe("AI Gateway fallback (AD-28)", () => {
  it("answers through the model directly when the gateway does not exist", async () => {
    const { run, calls, body } = await playground(false);
    expect(run.status).toBe("completed");
    expect(JSON.stringify(body)).toContain("hello from the model");
    expect(calls.map((c) => c.gateway !== null)).toEqual([true, false]);
  });

  it("uses the gateway when it exists", async () => {
    const { run, calls } = await playground(true);
    expect(run.status).toBe("completed");
    expect(calls.every((c) => c.gateway !== null)).toBe(true);
  });

  it("calls the model directly when no gateway is configured", async () => {
    const { run, calls } = await playground(true, null);
    expect(run.status).toBe("completed");
    expect(calls.every((c) => c.gateway === null)).toBe(true);
  });

  it("recognises only the missing-gateway error", () => {
    expect(isMissingGateway(new Error("model call failed: 2001: Please configure AI Gateway in the Cloudflare dashboard"))).toBe(true);
    expect(isMissingGateway(new Error("model call failed: HTTP 429 — rate limited"))).toBe(false);
  });
});
