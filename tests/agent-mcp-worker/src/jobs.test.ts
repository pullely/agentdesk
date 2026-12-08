import { jest } from "@jest/globals";
import type { DatabaseSync } from "node:sqlite";
import worker, { McpApprovals } from "@agent-mcp-worker/index";
import type { Env } from "@agent-mcp-worker/env";
import { sha256Hex } from "@agent-mcp-worker/mcp";
import { actionLine, scheduleLines } from "@agent-mcp-worker/jobs";
import { route as botsRoute } from "@bots-worker/router";
import { clearJobCaches } from "@bots-worker/jobs";
import { createAgentMcpRepository, createAgentsRepository, createSlackAdminRepository, createVault, kekRingFromEnv } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import { d1Over, migratedDatabase } from "./sqlite-d1";

// agentdesk-agent-jobs JB-7: an agent's jobs over MCP (design §8). The real
// bots-worker runs in-process as the connecting person; jobs-worker is a fake
// door that records what reached it. jobs.read is on by default; jobs.write
// and jobs.run ask first with a card that says what approving does; setting a
// secret always asks and never shows its value.

const ORG = "aaaaaaaa-0000-4000-8000-000000000001";
const PRJ = "cccccccc-0000-4000-8000-000000000003";
const CONNECTOR = "eeeeeeee-0000-4000-8000-000000000005";
const hex = (u: string) => u.replace(/-/g, "");
const subject = (uuid: string) => `usr_${hex(uuid)}`;
// A throwaway vault key for the test run: not a real secret.
const KEK = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
const SECRET_VALUE = "tok-jb7-test-value";

const standup = {
  name: "standup",
  tz: "Asia/Kolkata",
  triggers: [{ kind: "cron", expr: "0 9 * * 1-5", label: "weekday" }],
  action: { kind: "http", method: "POST", url: "https://hooks.example.com/standup", headers: { authorization: "Bearer {{secret.API_TOKEN}}" }, body: '{"text":"hi"}' },
};

async function setup(caps: Record<string, "off" | "allow" | "approve"> = {}) {
  clearJobCaches();
  const db: DatabaseSync = migratedDatabase();
  db.prepare("INSERT INTO projects_projects (id, org_id, name, slug, slug_lower) VALUES (?, ?, ?, ?, ?)").run(PRJ, ORG, "Ops bot", "ops", "ops");
  const sql = () => createSqlExecutor(d1Over(db) as never);
  const repo = createAgentsRepository(sql());
  const mcp = createAgentMcpRepository(sql());
  const tokenId = await createVault(repo, kekRingFromEnv({ VAULT_KEK_V1: KEK })!).put(ORG, "slack_bot_token", "xoxb-shared");
  await repo.upsertInstallation({ apiAppId: "ASHARED1", teamId: "T1", orgId: ORG, enterpriseId: null, teamName: "Acme", mode: "shared", projectId: null, botUserId: "UBOT", botTokenSecretId: tokenId, signingSecretId: null, scopes: "" });
  await createSlackAdminRepository(sql()).setManagementChannel({ orgId: ORG, teamId: "T1", channelId: "GADMIN1", name: "agentdesk-admins", createdByApp: true });
  if (Object.keys(caps).length) await mcp.setCapabilities(ORG, PRJ, caps as never);

  const policy = { fetch: jest.fn(async () => Response.json({ data: { allow: true } })) } as unknown as Fetcher;
  const membership = { fetch: jest.fn(async () => Response.json({ data: { memberships: [] } })) } as unknown as Fetcher;
  // jobs-worker's door, faked: what reached it, and a fire for Run now.
  const door: { door: string; body: any }[] = [];
  const jobs = {
    fetch: jest.fn(async (url: string, init?: RequestInit) => {
      const d = new URL(url).pathname.replace("/internal/jobs/", "");
      const body = JSON.parse(String(init?.body ?? "{}"));
      door.push({ door: d, body });
      if (d === "run") return Response.json({ data: { fire: { id: crypto.randomUUID(), outcome: body.dryRun ? "dry_run" : "succeeded", error: null, slot: "manual:1", dryRun: body.dryRun } } });
      if (d === "secret") return Response.json({ data: { name: body.name, set: body.value !== null } });
      return Response.json({ data: {} });
    }),
  } as unknown as Fetcher;
  const shared = { ENVIRONMENT: "test", PLATFORM_DB: d1Over(db) as unknown as D1Database, POLICY_WORKER: policy, MEMBERSHIP_WORKER: membership };
  const seen: { method: string; path: string; via: string | null; actor: string | null; ifMatch: string | null }[] = [];
  const bots = {
    fetch: async (url: string, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      seen.push({ method: init?.method ?? "GET", path: new URL(url).pathname, via: h.get("x-agentdesk-via"), actor: h.get("x-actor-subject-id"), ifMatch: h.get("if-match") });
      return botsRoute(new Request(url, init), { ...shared, JOBS_WORKER: jobs } as never);
    },
  } as unknown as Fetcher;
  const env: Env = {
    ENVIRONMENT: "stage",
    PUBLIC_HOST: "mcp.test",
    CONSOLE_URL: "https://console.test",
    PLATFORM_DB: d1Over(db) as unknown as D1Database,
    MEMBERSHIP_WORKER: membership,
    POLICY_WORKER: policy,
    BOTS_WORKER: bots,
    VAULT_KEK_V1: KEK,
    SLACK_API_URL: "https://slack.test/api/",
  };
  const slack: { method: string; body: any }[] = [];
  const spy = jest.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const method = String(input).replace("https://slack.test/api/", "");
    slack.push({ method, body: JSON.parse(String(init?.body ?? "{}")) });
    return Response.json({ ok: true, ts: `9.${slack.length}` });
  });
  const key = `adk_${crypto.randomUUID().replace(/-/g, "")}`;
  await mcp.createClient({ orgId: ORG, name: "Claude", kind: "key", grantedBy: CONNECTOR, allAgents: false, secretHash: await sha256Hex(key), keyPrefix: key.slice(0, 10), agents: [PRJ] });

  let nextId = 1;
  const rpc = async (method: string, params?: unknown) => {
    const res = await worker.fetch(
      new Request("https://mcp.test/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, ...(params ? { params } : {}) }) }),
      env,
    );
    return (await res.json()) as any;
  };
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const c = (await rpc("tools/call", { name, arguments: args })).result;
    const text = c.content[0].text as string;
    let value: any = text;
    try {
      value = JSON.parse(text);
    } catch {
      /* plain text */
    }
    return { isError: c.isError as boolean, text, value };
  };
  const approvals = new McpApprovals({} as ExecutionContext, env);
  const decide = (id: string, approved: boolean) => approvals.decide({ orgId: ORG, approvalId: id.replace(/^mca_/, "").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5"), approved, personSubject: subject(CONNECTOR) });
  const jobRows = () => db.prepare("SELECT name, deleted_at, paused_reason FROM agent_jobs").all() as { name: string; deleted_at: string | null; paused_reason: string | null }[];
  const vaultRows = () => (db.prepare("SELECT purpose FROM vault_secrets ORDER BY purpose").all() as { purpose: string }[]).map((r) => r.purpose);
  const cards = () => slack.filter((s) => s.method === "chat.postMessage" && s.body.channel === "GADMIN1").map((s) => JSON.stringify(s.body.blocks));
  const runLog = () => (db.prepare("SELECT redacted_io_json FROM agent_run_steps").all() as { redacted_io_json: string | null }[]).map((r) => r.redacted_io_json ?? "").join("\n");
  return { db, env, call, rpc, decide, door, seen, slack, cards, jobRows, vaultRows, runLog, restore: () => spy.mockRestore() };
}

type T = Awaited<ReturnType<typeof setup>>;
const withSetup = (caps: Record<string, "off" | "allow" | "approve">, fn: (t: T) => Promise<void>) => async () => {
  const t = await setup(caps);
  try {
    await fn(t);
  } finally {
    t.restore();
  }
};

describe("jobs over MCP (JB-7)", () => {
  it(
    "offers the job tools; job_list works by default, as the connecting person",
    withSetup({}, async (t) => {
      const tools = ((await t.rpc("tools/list")).result.tools as { name: string }[]).map((x) => x.name).filter((n) => n.startsWith("job_"));
      expect(tools.sort()).toEqual(["job_create", "job_delete", "job_fires", "job_get", "job_list", "job_pause", "job_resume", "job_run", "job_secret_set", "job_update"]);
      const caps = (await t.call("agent_list")).value[0].capabilities;
      expect(caps).toMatchObject({ "jobs.read": "allow", "jobs.write": "approve", "jobs.run": "approve" });

      const empty = await t.call("job_list");
      expect(empty).toMatchObject({ isError: false, value: [] });
      expect(t.seen.every((s) => s.actor === subject(CONNECTOR) && s.via === "mcp:Claude")).toBe(true);
    }),
  );

  it(
    "job_create posts a card with the next five times and the target host, and waits; Approve creates the job",
    withSetup({}, async (t) => {
      const asked = await t.call("job_create", standup);
      expect(asked.isError).toBe(false);
      expect(asked.value).toMatchObject({ status: "waiting_for_approval", id: expect.stringMatching(/^mca_/) });
      expect(asked.value.change[0]).toBe("+ new job “standup”");
      expect(asked.value.change).toContain("next 5 times (Asia/Kolkata):");
      expect(asked.value.change.filter((l: string) => l.startsWith("  ") && /09:00/.test(l))).toHaveLength(5);
      expect(asked.value.change).toContain("action: POST hooks.example.com");
      expect(asked.value.change).toContain("uses secrets: API_TOKEN (set them with job_secret_set)");
      // Nothing yet: the card is in the management channel, the job is not.
      expect(t.jobRows()).toEqual([]);
      const card = t.cards()[0]!;
      expect(card).toContain("asks to run `job_create` on *Ops bot*");
      expect(card).toContain("POST hooks.example.com");
      expect(card).toMatch(/agentdesk_mcp_approve.*agentdesk_mcp_deny/);

      const d = await t.decide(asked.value.id, true);
      expect(d).toMatchObject({ ok: true, status: "approved", result: { name: "standup", tz: "Asia/Kolkata", specVersion: 1 } });
      expect(t.jobRows()).toEqual([{ name: "standup", deleted_at: null, paused_reason: null }]);
      // The DO heard of it.
      expect(t.door.some((c) => c.door === "sync")).toBe(true);
      const listed = await t.call("job_list");
      expect(listed.value).toEqual([expect.objectContaining({ name: "standup", action: "POST hooks.example.com", triggers: ["cron 0 9 * * 1-5"], specVersion: 1 })]);
    }),
  );

  it(
    "Deny creates nothing",
    withSetup({}, async (t) => {
      const asked = await t.call("job_create", standup);
      expect(await t.decide(asked.value.id, false)).toMatchObject({ ok: true, status: "denied" });
      expect(t.jobRows()).toEqual([]);
      expect(t.seen.filter((s) => s.method === "POST" && s.path.endsWith("/jobs"))).toEqual([]);
    }),
  );

  it(
    "an invalid job is the client's answer, not a card",
    withSetup({}, async (t) => {
      const r = await t.call("job_create", { ...standup, triggers: [{ kind: "cron", expr: "*/5 * * * *" }] });
      expect(r.isError).toBe(true);
      // The free plan's 60-minute minimum, from bots-worker.
      expect(r.text).toMatch(/60/);
      expect(t.cards()).toEqual([]);
      const bad = await t.call("job_create", { ...standup, action: { kind: "http", method: "POST", url: "http://10.0.0.1/x" } });
      expect(bad.isError).toBe(true);
      expect(t.cards()).toEqual([]);
    }),
  );

  it(
    "jobs.write off refuses the tool with a clear message; jobs.read off hides the read tools",
    withSetup({ "jobs.write": "off", "jobs.read": "off" }, async (t) => {
      const r = await t.call("job_create", standup);
      expect(r).toMatchObject({ isError: true, text: "Ops bot does not allow jobs.write over MCP." });
      const s = await t.call("job_secret_set", { job: "standup", name: "API_TOKEN", value: SECRET_VALUE });
      expect(s).toMatchObject({ isError: true, text: "Ops bot does not allow jobs.write over MCP." });
      expect((await t.call("job_list")).text).toBe("Ops bot does not allow jobs.read over MCP.");
      const tools = ((await t.rpc("tools/list")).result.tools as { name: string }[]).map((x) => x.name);
      expect(tools.filter((n) => n.startsWith("job_"))).toEqual(["job_run"]);
      expect(t.cards()).toEqual([]);
      expect(t.seen).toEqual([]);
      // The refused secret's value is not in the run log.
      expect(t.runLog()).not.toContain(SECRET_VALUE);
    }),
  );

  it(
    "with jobs.write and jobs.run allowed: create, update with If-Match, pause, resume, run and delete at once",
    withSetup({ "jobs.write": "allow", "jobs.run": "allow" }, async (t) => {
      const created = await t.call("job_create", standup);
      expect(created).toMatchObject({ isError: false, value: { name: "standup", specVersion: 1 } });
      const upd = await t.call("job_update", { job: "standup", description: "Morning ping" });
      expect(upd.value).toMatchObject({ description: "Morning ping", specVersion: 2 });
      expect(t.seen.find((s) => s.method === "PATCH")!.ifMatch).toBe('"1"');
      // A stale version is refused by bots-worker.
      const stale = await t.call("job_update", { job: "standup", description: "x", if_version: 1 });
      expect(stale.isError).toBe(true);
      expect(stale.text).toMatch(/changed since you read it/);
      expect((await t.call("job_pause", { job: "standup" })).value).toMatchObject({ paused: "manual" });
      expect((await t.call("job_resume", { job: "standup" })).value).toMatchObject({ paused: null });
      const ran = await t.call("job_run", { job: "standup", dry_run: true, params: { greeting: "hi" } });
      expect(ran.value.fire).toMatchObject({ id: expect.stringMatching(/^jf_/), outcome: "dry_run" });
      expect(t.door.find((c) => c.door === "run")!.body).toMatchObject({ dryRun: true, params: { greeting: "hi" } });
      expect((await t.call("job_get", { job: created.value.id })).value.name).toBe("standup");
      expect((await t.call("job_fires", { job: "standup" })).value).toMatchObject({ job: created.value.id, fires: [] });
      const del = await t.call("job_delete", { job: "standup" });
      expect(del.value).toMatchObject({ deleted: true });
      expect((await t.call("job_get", { job: "standup" })).text).toMatch(/no job "standup"/);
      expect(t.cards()).toEqual([]);
    }),
  );

  it(
    "job_update asks first with the new schedule's times and a new target host flagged",
    withSetup({ "jobs.write": "allow" }, async (t) => {
      await t.call("job_create", standup);
      await t.db.prepare("INSERT INTO agent_mcp_capabilities (org_id, project_id, capability, mode) VALUES (?, ?, 'jobs.write', 'approve') ON CONFLICT (project_id, capability) DO UPDATE SET mode = 'approve'").run(ORG, PRJ);
      const asked = await t.call("job_update", { job: "standup", triggers: [{ kind: "cron", expr: "30 17 * * 5" }], action: { ...standup.action, url: "https://other.example.net/hook" } });
      expect(asked.value.status).toBe("waiting_for_approval");
      expect(asked.value.change).toEqual(
        expect.arrayContaining(["~ job “standup”", "next 5 times (Asia/Kolkata):", "action: POST hooks.example.com → POST other.example.net", "! new target host: other.example.net"]),
      );
      expect(asked.value.change.filter((l: string) => /17:30/.test(l))).toHaveLength(5);
      expect(await t.decide(asked.value.id, true)).toMatchObject({ ok: true, result: { specVersion: 2, spec: { action: { url: "https://other.example.net/hook" } } } });
    }),
  );

  it(
    "job_secret_set always asks, even when jobs.write is allowed; the value is sealed, never shown, and set on Approve",
    withSetup({ "jobs.write": "allow" }, async (t) => {
      await t.call("job_create", standup);
      const before = t.vaultRows();
      const asked = await t.call("job_secret_set", { job: "standup", name: "API_TOKEN", value: SECRET_VALUE });
      expect(asked.value).toMatchObject({ status: "waiting_for_approval", change: ["set secret API_TOKEN on job “standup” (POST hooks.example.com); the value is sealed and never shown"] });
      expect(asked.value.message).toMatch(/always asks first/);
      // Sealed: one more vault row; nowhere in the approval, the card, the answer or the run log.
      expect(t.vaultRows().length).toBe(before.length + 1);
      const held = (t.db.prepare("SELECT input_json FROM agent_mcp_approvals").get() as { input_json: string }).input_json;
      for (const place of [held, asked.text, t.cards().join("\n"), t.runLog()]) expect(place).not.toContain(SECRET_VALUE);
      expect(t.door.filter((c) => c.door === "secret")).toEqual([]);

      const d = await t.decide(asked.value.id, true);
      expect(d).toMatchObject({ ok: true, status: "approved", result: { secret: "API_TOKEN", set: true } });
      expect(t.door.find((c) => c.door === "secret")!.body).toMatchObject({ name: "API_TOKEN", value: SECRET_VALUE });
      // The sealed copy is gone once it has been used.
      expect(t.vaultRows()).toEqual(before);
      // Once: a second decision is refused and nothing is sent again.
      expect(await t.decide(asked.value.id, true)).toMatchObject({ ok: false, code: "conflict" });
      expect(t.door.filter((c) => c.door === "secret")).toHaveLength(1);
    }),
  );

  it(
    "a denied secret is never set and its sealed value goes",
    withSetup({}, async (t) => {
      await t.db.prepare("INSERT INTO agent_mcp_capabilities (org_id, project_id, capability, mode) VALUES (?, ?, 'jobs.write', 'allow')").run(ORG, PRJ);
      await t.call("job_create", standup);
      const before = t.vaultRows();
      const asked = await t.call("job_secret_set", { job: "standup", name: "API_TOKEN", value: SECRET_VALUE });
      expect(t.vaultRows().length).toBe(before.length + 1);
      expect(await t.decide(asked.value.id, false)).toMatchObject({ ok: true, status: "denied" });
      expect(t.vaultRows()).toEqual(before);
      expect(t.door.filter((c) => c.door === "secret")).toEqual([]);
      const bad = await t.call("job_secret_set", { job: "standup", name: "api-token", value: SECRET_VALUE });
      expect(bad).toMatchObject({ isError: true, text: expect.stringMatching(/UPPER_SNAKE/) });
    }),
  );

  it(
    "job_run asks first by default and fires on Approve",
    withSetup({ "jobs.write": "allow" }, async (t) => {
      await t.call("job_create", standup);
      const asked = await t.call("job_run", { job: "standup" });
      expect(asked.value).toMatchObject({ status: "waiting_for_approval", change: ["run job “standup” now", "action: POST hooks.example.com"] });
      expect(t.door.filter((c) => c.door === "run")).toEqual([]);
      expect(await t.decide(asked.value.id, true)).toMatchObject({ ok: true, result: { fire: { outcome: "succeeded" } } });
      expect(t.door.filter((c) => c.door === "run")).toHaveLength(1);
    }),
  );
});

describe("job card lines (JB-7)", () => {
  it("names the action by method and host, or relay, or the agent's prompt", () => {
    expect(actionLine({ kind: "http", method: "GET", url: "https://api.example.com/x?y=1" } as never)).toBe("GET api.example.com");
    expect(actionLine({ kind: "relay", relay: "latest" } as never)).toBe("post to relay latest");
    expect(actionLine({ kind: "agent", prompt: "Summarise the week" } as never)).toBe("run the agent: “Summarise the week”");
  });

  it("lists the next times with their labels, or says there are none", () => {
    expect(scheduleLines({ tz: "UTC", next: [] })).toEqual(["no scheduled times: it fires on its events or when run"]);
    expect(scheduleLines({ tz: "UTC", next: [{ at: "2026-12-09T09:00:00Z", local: "Wed 9 Dec 09:00", labels: ["weekday"] }] })).toEqual(["next time (UTC):", "  Wed 9 Dec 09:00 [weekday]"]);
  });
});
