import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Agentdesk } from "@saas/sdk";
import type { Job, JobFire, JobPreview } from "@saas/contracts/jobs";
import { wrap } from "@web-console-next/lib/api";
import {
  apiErrorLine,
  countLine,
  describeCron,
  emptyForm,
  fireRow,
  formFromJob,
  jobControls,
  jobRow,
  localTime,
  parseHeaders,
  previewView,
  requestFromForm,
  runBody,
  secretFields,
  type JobForm,
} from "@web-console-next/components/agents/builder/jobs-model";
import { FireHistoryView, JobsListView, PreviewPanel, SecretFieldsView } from "@web-console-next/components/agents/builder/jobs";

// agentdesk-agent-jobs JB-6: the agent builder's Jobs tab (design §10). The
// React view wires these: the editor's form becomes the API's request, Test
// is the server's preview (nothing is sent), Run now posts params and dry
// run, the history renders fires. A viewer gets no controls and sees no
// bodies, responses or secret details.

interface Call {
  url: string;
  init: RequestInit;
}
function scripted(bodies: Array<{ status: number; body: unknown }>) {
  const calls: Call[] = [];
  let i = 0;
  const fetch = (async (input: unknown, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    const r = bodies[Math.min(i++, bodies.length - 1)]!;
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json" } });
  }) as typeof globalThis.fetch;
  return { client: new Agentdesk({ baseUrl: "https://api.test", fetch }), calls };
}
const ok = (data: unknown, meta: Record<string, unknown> = {}) => ({ status: 200, body: { data, meta: { requestId: "req_x", cursor: null, ...meta } } });
const bodyOf = (c: Call) => JSON.parse(String(c.init.body));

const ORG = "org_1";
const PRJ = "prj_1";
const IST = "Asia/Kolkata";

const policy = { overlap: "skip", retry: "none", catch_up: "latest", catch_up_window: 60, max_chain: 0, pause_after_failures: 5, dry_run: false } as const;
const http = {
  kind: "http",
  method: "POST",
  url: "https://inspector.example.com/in",
  headers: { authorization: "Bearer {{secret.API_TOKEN}}" },
  body: '{"labels": {{json fire.labels}}}',
  content_type: "application/json",
  timeout_seconds: 15,
  success: ["2xx"],
  capture: [],
  sign: false,
} as const;
const savedJob = (over: Partial<Job> = {}): Job =>
  ({
    id: "job_1",
    projectId: PRJ,
    name: "standup",
    description: null,
    enabled: true,
    tz: IST,
    spec: {
      triggers: [
        { id: "jt_a", kind: "cron", expr: "0 9 * * *", label: "digest" },
        { id: "jt_b", kind: "cron", expr: "0 9,11 * * *", label: "inbox" },
      ],
      action: http,
      policy,
      params: {},
    },
    specVersion: 1,
    secrets: [{ name: "API_TOKEN", setBy: "user:usr_1", setAt: "2026-12-08T03:00:00Z" }],
    nextAt: "2026-12-09T03:30:00Z",
    lastFireAt: null,
    lastOutcome: null,
    pausedReason: null,
    createdBy: "user:usr_1",
    createdAt: "2026-12-08T03:00:00Z",
    updatedBy: "user:usr_1",
    updatedAt: "2026-12-08T03:00:00Z",
    ...over,
  }) as Job;
const preview: JobPreview = {
  tz: IST,
  next: [
    { at: "2026-12-09T03:30:00Z", local: "2026-12-09 09:00", labels: ["digest", "inbox"] },
    { at: "2026-12-09T05:30:00Z", local: "2026-12-09 11:00", labels: ["inbox"] },
    { at: "2026-12-10T03:30:00Z", local: "2026-12-10 09:00", labels: ["digest", "inbox"] },
    { at: "2026-12-10T05:30:00Z", local: "2026-12-10 11:00", labels: ["inbox"] },
    { at: "2026-12-11T03:30:00Z", local: "2026-12-11 09:00", labels: ["digest", "inbox"] },
  ],
  request: { method: "POST", url: "https://inspector.example.com/in", headers: { authorization: "Bearer ‹secret API_TOKEN›", "content-type": "application/json" }, body: '{"labels": ["digest","inbox"]}' },
  secrets: ["API_TOKEN"],
};
const fire = (over: Partial<JobFire> = {}): JobFire => ({
  id: "jf_1",
  jobId: "job_1",
  reason: "manual",
  slot: "manual:x",
  labels: [],
  events: [],
  dryRun: false,
  outcome: "succeeded",
  attempt: 1,
  startedAt: "2026-12-08T04:00:00Z",
  endedAt: "2026-12-08T04:00:01Z",
  httpStatus: 201,
  durationMs: 840,
  responseExcerpt: '{"session_url": "https://app.example/s/1"}',
  captured: { session_url: "https://app.example/s/1", count: 3 },
  runId: null,
  error: null,
  by: "user:usr_1",
  ...over,
});

const html = (el: React.ReactElement) => renderToStaticMarkup(el);

describe("the Jobs tab (JB-6): a person's path", () => {
  it("creates a two-entry schedule, sees the next five times in IST, tests without sending, runs it now and sees the fire", async () => {
    // The editor: two schedule entries with labels, in IST.
    const form: JobForm = {
      ...emptyForm(IST),
      name: "standup",
      schedule: [
        { expr: "0 9 * * *", label: "digest" },
        { expr: "0 9,11 * * *", label: "inbox" },
      ],
      url: "https://inspector.example.com/in",
      headers: "Authorization: Bearer {{secret.API_TOKEN}}",
      body: '{"labels": {{json fire.labels}}}',
    };
    const req = requestFromForm(form);
    if (!req.ok) throw new Error(req.message);
    expect(req.request.triggers).toEqual([
      { kind: "cron", expr: "0 9 * * *", label: "digest" },
      { kind: "cron", expr: "0 9,11 * * *", label: "inbox" },
    ]);
    expect(req.request.tz).toBe(IST);
    expect(req.request.action).toMatchObject({ kind: "http", method: "POST", headers: { Authorization: "Bearer {{secret.API_TOKEN}}" } });

    const { client, calls } = scripted([
      ok(preview), // Test: jobs:preview for the unsaved spec
      ok(savedJob()), // Create
      ok({ fire: { id: "jf_1", jobId: "job_1", reason: "manual", slot: "manual:x", labels: [], dryRun: true, outcome: "dry_run", error: null } }), // Run now
      ok([fire({ outcome: "dry_run", dryRun: true, httpStatus: null, durationMs: null, responseExcerpt: null, captured: null })]), // History
    ]);

    // Test: the server's preview. One call, to :preview; the target is not called.
    const p = await wrap(() => client.jobs.previewSpec(ORG, PRJ, req.request));
    expect(p.ok).toBe(true);
    expect(calls[0]!.url).toBe(`https://api.test/v1/organizations/${ORG}/projects/${PRJ}/jobs:preview`);
    expect(calls.every((c) => !c.url.includes("inspector.example.com"))).toBe(true);
    const view = previewView((p as { data: JobPreview }).data);
    expect(view.next).toHaveLength(5);
    expect(view.next[0]!.labels).toBe("digest, inbox");
    expect(view.next[1]!.labels).toBe("inbox");
    expect(view.next[0]!.local).toMatch(/^2026-12-09 09:00 (IST|GMT\+5:30)$/);
    const panel = html(React.createElement(PreviewPanel, { preview: view, error: null }));
    expect(panel).toContain("Next five times");
    expect(panel).toContain("nothing was sent");
    expect(panel).toContain("‹secret API_TOKEN›");

    // Create.
    const created = await wrap(() => client.jobs.create(ORG, PRJ, req.request));
    expect(created.ok).toBe(true);
    expect(calls[1]!.init.method).toBe("POST");
    expect(bodyOf(calls[1]!).triggers).toHaveLength(2);

    // Run now, dry run, with params.
    const rb = runBody('{"greeting": "hi"}', true);
    if (!rb.ok) throw new Error(rb.message);
    const run = await wrap(() => client.jobs.run(ORG, PRJ, "job_1", rb.body));
    expect(run.ok).toBe(true);
    expect(calls[2]!.url).toBe(`https://api.test/v1/organizations/${ORG}/projects/${PRJ}/jobs/job_1:run`);
    expect(bodyOf(calls[2]!)).toEqual({ params: { greeting: "hi" }, dry_run: true });

    // The fire in the history.
    const fires = await wrap(() => client.jobs.fires(ORG, PRJ, "job_1", { limit: 50 }));
    if (!fires.ok) throw new Error("fires");
    const rows = fires.data.map((f) => fireRow(f, IST));
    expect(rows[0]).toMatchObject({ when: "2026-12-08 09:30", reason: "Run now", outcome: { label: "Dry run", tone: "ask" }, status: "—", by: "a person" });
    expect(html(React.createElement(FireHistoryView, { rows }))).toContain("Dry run");
  });

  it("saves an edit with If-Match and explains a conflict", async () => {
    const job = savedJob({ specVersion: 4 });
    const form = formFromJob(job);
    expect(form.schedule).toEqual([
      { id: "jt_a", expr: "0 9 * * *", label: "digest" },
      { id: "jt_b", expr: "0 9,11 * * *", label: "inbox" },
    ]);
    expect(form.headers).toBe("authorization: Bearer {{secret.API_TOKEN}}");
    const req = requestFromForm({ ...form, retries: "3", backoffSeconds: "30" });
    if (!req.ok) throw new Error(req.message);
    expect(req.request.policy?.retry).toEqual({ attempts: 3, backoff_seconds: 30 });
    expect(req.request.triggers[0]).toEqual({ id: "jt_a", kind: "cron", expr: "0 9 * * *", label: "digest" });

    const { client, calls } = scripted([{ status: 412, body: { error: { code: "precondition_failed", message: "The job changed." } } }]);
    const r = await wrap(() => client.jobs.update(ORG, PRJ, job.id, req.request, { ifVersion: job.specVersion }));
    expect(new Headers(calls[0]!.init.headers).get("if-match")).toBe("4");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(apiErrorLine(r.error).message).toMatch(/Someone else changed this job/);
  });

  it("the list shows the next fire in the job's zone and the last outcome", () => {
    const row = jobRow(savedJob({ lastOutcome: "failed" }));
    expect(row.when).toBe("2 schedule entries");
    expect(row.next).toMatch(/^2026-12-09 09:00 (IST|GMT\+5:30)$/);
    expect(row.last).toEqual({ label: "Failed", tone: "danger" });
    expect(jobRow(savedJob({ pausedReason: "failures" }))).toMatchObject({ state: "paused", next: "—", pausedWhy: "paused after repeated failures" });
    expect(jobRow(savedJob({ spec: { ...savedJob().spec, triggers: [{ kind: "cron", expr: "0 9 * * 1-5" }] } })).when).toBe("Weekdays at 09:00");
    expect(countLine([savedJob()], { jobsPerAgent: 3, minIntervalMinutes: 60, firesMonthly: 1000, agentRuns: false })).toBe("1 of 3 jobs");
    expect(countLine([], null)).toBe("0 jobs");
  });

  it("the history shows captured links, values, the status and the excerpt", () => {
    const row = fireRow(fire({ attempt: 3 }), IST);
    expect(row).toMatchObject({ status: "201", duration: "840 ms", attempt: "attempt 3", links: [{ name: "session_url", href: "https://app.example/s/1" }], values: [{ name: "count", text: "3" }] });
    const out = html(React.createElement(FireHistoryView, { rows: [row] }));
    expect(out).toContain('href="https://app.example/s/1"');
    expect(out).toContain("Response");
    expect(out).toContain("HTTP 201");
  });
});

describe("the Jobs tab (JB-6): a viewer", () => {
  it("gets no controls, and sees jobs and outcomes but no bodies, responses or secret details", () => {
    expect(jobControls(false)).toEqual({ create: false, edit: false, run: false, toggle: false, secrets: false, test: true });
    expect(jobControls(true)).toEqual({ create: true, edit: true, run: true, toggle: true, secrets: true, test: true });

    // The list: on/off as a badge, no switch.
    const list = html(React.createElement(JobsListView, { rows: [jobRow(savedJob({ lastOutcome: "succeeded" }))], selected: null, canToggle: false, onSelect: () => undefined, onToggle: () => undefined }));
    expect(list).toContain("standup");
    expect(list).toContain("Succeeded");
    expect(list).not.toContain('role="switch"');

    // Secrets: as the API gives a viewer (names only), no input, no who or when.
    const viewerJob = savedJob({ secrets: [{ name: "API_TOKEN" }] });
    const fields = secretFields(viewerJob, "", false, false);
    expect(fields).toEqual([{ name: "API_TOKEN", set: true, detail: null, used: false }]);
    const secrets = html(React.createElement(SecretFieldsView, { fields, canWrite: false }));
    expect(secrets).toContain("API_TOKEN");
    expect(secrets).not.toContain("<input");
    expect(secrets).not.toContain("set by");
    // Even with the details present, a viewer's fields do not show them.
    expect(secretFields(savedJob(), "", false, false)[0]!.detail).toBeNull();
    expect(secretFields(savedJob(), "", false, true)[0]!.detail).toBe("set by a person on 2026-12-08");

    // A viewer's fires come without excerpt or captures: none is rendered.
    const viewerFire = fire({ responseExcerpt: null, captured: null, events: [] });
    const history = html(React.createElement(FireHistoryView, { rows: [fireRow(viewerFire, IST)] }));
    expect(history).toContain("Succeeded");
    expect(history).not.toContain("Response");
    expect(history).not.toContain("<a ");

    // A viewer's preview has no request: the panel shows the times only.
    const panel = html(React.createElement(PreviewPanel, { preview: previewView({ ...preview, request: null }), error: null }));
    expect(panel).toContain("Next five times");
    expect(panel).not.toContain("sends");
  });

  it("an editor's secret field is write-only: a password input, empty, never a value", () => {
    const fields = secretFields(savedJob(), "X-Key: {{secret.OTHER}}", true, true);
    expect(fields.map((f) => [f.name, f.set, f.used])).toEqual([
      ["API_TOKEN", true, false],
      ["OTHER", false, true],
      ["SIGNING_SECRET", false, true],
    ]);
    const out = html(React.createElement(SecretFieldsView, { fields, canWrite: true }));
    expect(out).toContain('type="password"');
    expect(out).toContain('value=""');
    expect(out).toContain("not set: fires will fail");
  });
});

describe("the Jobs tab (JB-6): the pieces", () => {
  it("describes common cron shapes", () => {
    expect(describeCron("0 9 * * *")).toBe("Every day at 09:00");
    expect(describeCron("0 9,11 * * *")).toBe("Every day at 09:00 and 11:00");
    expect(describeCron("0 9 * * 1-5")).toBe("Weekdays at 09:00");
    expect(describeCron("30 8 * * 1")).toBe("Mondays at 08:30");
    expect(describeCron("*/15 * * * *")).toBe("Every 15 minutes");
    expect(describeCron("0 */2 * * *")).toBe("Every 2 hours at :00");
    expect(describeCron("0 10 1 * *")).toBe("Day 1 of every month at 10:00");
    expect(describeCron("@daily")).toBe("Every day at 00:00");
    expect(describeCron("5 4 * 2 *")).toBe("5 4 * 2 *");
  });

  it("parses headers and refuses bad form fields by name", () => {
    expect(parseHeaders("A: 1\n\nB-c: x: y")).toEqual({ ok: true, headers: { A: "1", "B-c": "x: y" } });
    expect(parseHeaders("no colon")).toMatchObject({ ok: false, line: 1 });
    const base = { ...emptyForm("UTC"), name: "ok", url: "https://h.example/x" };
    expect(requestFromForm({ ...base, name: "Bad Name" })).toMatchObject({ ok: false, field: "name" });
    expect(requestFromForm({ ...base, url: "http://h.example" })).toMatchObject({ ok: false, field: "url" });
    expect(requestFromForm({ ...base, timeoutSeconds: "60" })).toMatchObject({ ok: false, field: "timeoutSeconds" });
    expect(requestFromForm({ ...base, success: "ok" })).toMatchObject({ ok: false, field: "success" });
    expect(requestFromForm({ ...base, params: "[1]" })).toMatchObject({ ok: false, field: "params" });
    expect(requestFromForm({ ...base, schedule: [{ expr: " ", label: "" }] })).toMatchObject({ ok: false, field: "schedule.0" });
    const get = requestFromForm({ ...base, method: "GET", body: '{"a":1}' });
    expect(get.ok && "body" in get.request.action).toBe(false);
    const codes = requestFromForm({ ...base, success: "200, 4XX" });
    expect(codes.ok && (codes.request.action as { success: unknown }).success).toEqual([200, "4xx"]);
  });

  it("reads API refusals", () => {
    expect(apiErrorLine({ code: "unprocessable", message: "Invalid", details: { fields: { triggers: ["fires every 5 minutes; limit.job_min_interval_minutes is 60"] } } })).toEqual({
      field: "triggers",
      message: "triggers: fires every 5 minutes; limit.job_min_interval_minutes is 60",
    });
    expect(apiErrorLine({ code: "quota_exceeded", message: "The agent has its plan's 3 jobs.", details: { limit: "limit.jobs_per_agent" } }).message).toBe("The agent has its plan's 3 jobs. (limit.jobs_per_agent)");
    expect(runBody("[1]", false)).toMatchObject({ ok: false });
    expect(runBody("{}", false)).toEqual({ ok: true, body: {} });
  });

  it("shows times in the job's zone", () => {
    expect(localTime("2026-12-08T03:30:00Z", IST)).toBe("2026-12-08 09:00");
    expect(localTime("2026-12-08T03:30:00Z", "America/New_York")).toBe("2026-12-07 22:30");
    expect(localTime(null, IST)).toBe("—");
  });
});

describe("the Jobs tab keeps what it does not edit (JB-10)", () => {
  it("a job with a webhook or store trigger and a relay action is saved with them unchanged", () => {
    const job = savedJob({
      spec: {
        triggers: [
          { id: "jt_a", kind: "cron", expr: "0 9 * * *", label: "digest" },
          { id: "jt_hook0001", kind: "webhook" },
          { id: "jt_store001", kind: "store", store: "orders", ops: ["put"] },
        ],
        action: { kind: "relay", relay: "latest", text: "Fired: {{fire.reason}}" },
        policy,
        params: {},
      },
    } as Partial<Job>);
    const form = formFromJob(job);
    expect(form.keptTriggers).toEqual([
      { id: "jt_hook0001", kind: "webhook" },
      { id: "jt_store001", kind: "store", store: "orders", ops: ["put"] },
    ]);
    // A schedule change only: the webhook (and its secret) and the relay action stay.
    const req = requestFromForm({ ...form, schedule: [{ id: "jt_a", expr: "0 10 * * *", label: "digest" }] });
    if (!req.ok) throw new Error(req.message);
    expect(req.request.triggers).toEqual([
      { id: "jt_a", kind: "cron", expr: "0 10 * * *", label: "digest" },
      { id: "jt_hook0001", kind: "webhook" },
      { id: "jt_store001", kind: "store", store: "orders", ops: ["put"] },
    ]);
    expect(req.request.action).toEqual({ kind: "relay", relay: "latest", text: "Fired: {{fire.reason}}" });
  });

  it("an http job with cron only is unchanged", () => {
    const form = formFromJob(savedJob());
    expect(form.keptTriggers).toEqual([]);
    expect(form.keptAction).toBeUndefined();
  });
});

describe("the Jobs tab edits the agent action (JB-12)", () => {
  const digest = {
    kind: "agent",
    prompt: "Write the digest for {{fire.date}}.",
    channel: "C0AGENT1",
    thread: "per_job",
    output: { store: "digests", key: "{{fire.date}}" },
    max_steps: 20,
    max_minutes: 10,
    approval_timeout_minutes: 60,
  } as const;
  const agentJob = () => savedJob({ name: "digest", secrets: [], spec: { ...savedJob().spec, action: digest } } as Partial<Job>);

  it("an agent job round-trips through the form unchanged, and is not a kept action", () => {
    const form = formFromJob(agentJob());
    expect(form).toMatchObject({ actionKind: "agent", prompt: digest.prompt, channel: "C0AGENT1", thread: "per_job", outputStore: "digests", outputKey: "{{fire.date}}", maxSteps: "20", maxMinutes: "10", approvalTimeoutMinutes: "60" });
    expect(form.keptAction).toBeUndefined();
    const req = requestFromForm(form);
    if (!req.ok) throw new Error(req.message);
    expect(req.request.action).toEqual(digest);
  });

  it("a new job switched to Run the agent becomes an agent action: a silent run, no output, the agent's own step limit", () => {
    const req = requestFromForm({ ...emptyForm(IST), name: "think", actionKind: "agent", prompt: "  Check the queue.  " });
    if (!req.ok) throw new Error(req.message);
    expect(req.request.action).toEqual({ kind: "agent", prompt: "Check the queue.", thread: "new", max_minutes: 10, approval_timeout_minutes: 60 });
  });

  it("refuses the agent fields by name, with the spec's bounds", () => {
    const base: JobForm = { ...formFromJob(agentJob()) };
    const field = (over: Partial<JobForm>) => {
      const r = requestFromForm({ ...base, ...over });
      return r.ok ? null : r.field;
    };
    expect(field({ prompt: " " })).toBe("prompt");
    expect(field({ channel: "general" })).toBe("channel");
    expect(field({ outputStore: "Digests" })).toBe("outputStore");
    expect(field({ outputKey: "" })).toBe("outputKey");
    expect(field({ maxSteps: "51" })).toBe("maxSteps");
    expect(field({ maxMinutes: "31" })).toBe("maxMinutes");
    expect(field({ approvalTimeoutMinutes: "0" })).toBe("approvalTimeoutMinutes");
    // The http fields are not checked for an agent job.
    expect(field({ url: "https://" })).toBeNull();
  });

  it("the history links a fire to its run trace", () => {
    const row = fireRow(fire({ httpStatus: null, captured: null, responseExcerpt: null, runId: "run_00000000000040008000000000000042" }), IST);
    expect(row.runId).toBe("run_00000000000040008000000000000042");
    const opened: string[] = [];
    const el = FireHistoryView({ rows: [row], onOpenRun: (id) => opened.push(id) });
    const markup = html(el);
    expect(markup).toContain("run_00000000000040008000000000000042");
    expect(markup).toContain('aria-label="Open run run_00000000000040008000000000000042"');
    expect(markup).not.toContain("HTTP —");
    // The link calls back with the run id (the tab opens the trace drawer with it).
    const find = (n: React.ReactNode): React.ReactElement<{ onClick?: () => void; "aria-label"?: string }> | null => {
      if (!n || typeof n !== "object") return null;
      if (Array.isArray(n)) return n.map(find).find(Boolean) ?? null;
      const e = n as React.ReactElement<{ children?: React.ReactNode; onClick?: () => void; "aria-label"?: string }>;
      if (e.props?.["aria-label"]?.startsWith("Open run")) return e;
      return find(e.props?.children);
    };
    find(el)!.props.onClick!();
    expect(opened).toEqual(["run_00000000000040008000000000000042"]);
    // An http fire has no run link.
    expect(fireRow(fire(), IST).runId).toBeNull();
  });
});
