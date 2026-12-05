import type { DatabaseSync } from "node:sqlite";
import worker from "@agent-runtime-worker/index";
import type { Env } from "@agent-runtime-worker/env";
import { createAgentsRepository } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import { d1Over, migratedDatabase } from "./sqlite-d1";

// agentdesk AD-36: with no draft, the playground runs the published prompt and
// model on the live grants, so a tool granted after publishing can be tried at
// once. Found on stage: BrokeCRM tools allowed after v2 was published never
// reached the model ("I currently have no tools available").

const ORG = "aaaaaaaa-0000-4000-8000-000000000001";
const PRJ = "cccccccc-0000-4000-8000-000000000003";

function recordingAI() {
  const offered: string[][] = [];
  return {
    offered,
    async run(_model: string, inputs: any) {
      offered.push((inputs?.tools ?? []).map((t: any) => t?.function?.name ?? t?.name));
      return { choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } };
    },
  };
}

describe("playground grants (AD-36)", () => {
  it("offers a tool granted after publishing, though there is no draft", async () => {
    const db: DatabaseSync = migratedDatabase();
    db.prepare("INSERT INTO projects_projects (id, org_id, name, slug, slug_lower) VALUES (?, ?, ?, ?, ?)").run(PRJ, ORG, "Ops bot", "ops", "ops");
    const repo = createAgentsRepository(createSqlExecutor(d1Over(db) as never));
    await repo.updateDraft(ORG, PRJ, { systemPrompt: "You are {{bot_name}}." }, null);
    await repo.replaceGrants(ORG, PRJ, [], null);
    await repo.publishDraft(ORG, PRJ, []);
    await repo.replaceGrants(ORG, PRJ, [{ serverId: "builtin", toolName: "getWeather", mode: "allow" }], null);
    expect(await repo.getVersionByStatus(ORG, PRJ, "draft")).toBeNull();

    const ai = recordingAI();
    const env: Env = { ENVIRONMENT: "stage", PLATFORM_DB: d1Over(db) as unknown as D1Database, AI: ai as unknown as Ai };
    const res = await worker.fetch(
      new Request("https://agent-runtime.internal/internal/playground", { method: "POST", body: JSON.stringify({ orgId: ORG, projectId: PRJ, messages: [{ role: "user", content: "weather?" }] }) }),
      env,
    );
    expect(res.status).toBe(200);
    expect(ai.offered[0]).toEqual(["getWeather"]);
    // The published version keeps its own snapshot: Slack runs what was published.
    expect((await repo.getVersionByStatus(ORG, PRJ, "published"))!.toolGrants).toEqual([]);
  });
});
