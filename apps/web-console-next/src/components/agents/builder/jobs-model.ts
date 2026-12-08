// agentdesk-agent-jobs JB-6 — the Jobs tab's model (design §10): what the
// agent builder shows of an agent's jobs, kept apart from React so it is
// unit-tested. The list with the next fire in the job's zone and the last
// outcome; the editor's form, turned into the API's request; the cron
// helper; secrets as write-only fields; Test (a preview, nothing sent);
// Run now (params, dry run); the history. A viewer gets no controls, and
// the API already hides bodies, responses and secret details from one.

import type { AgentAction, CreateJobRequest, HttpCapture, Job, JobAction, JobFire, JobFireOutcome, JobPlanLimits, JobPreview, JobTrigger } from "@saas/contracts/jobs";
import { JOB_NAME_RE, JOB_SECRET_NAME_RE } from "@saas/contracts/jobs";

// ── outcomes and times ──────────────────────────────────────

export const OUTCOME_LABELS: Record<JobFireOutcome, string> = {
  running: "Running",
  succeeded: "Succeeded",
  failed: "Failed",
  timed_out: "Timed out",
  skipped_overlap: "Skipped: still running",
  skipped_quota: "Skipped: monthly limit",
  skipped_paused: "Skipped: paused",
  dry_run: "Dry run",
  relay_closed: "Relay closed",
  denied: "Denied",
};

export type Tone = "success" | "danger" | "info" | "muted" | "ask";

export function outcomeTone(o: JobFireOutcome | null): Tone {
  if (o === "succeeded") return "success";
  if (o === "failed" || o === "timed_out" || o === "denied" || o === "relay_closed") return "danger";
  if (o === "running") return "info";
  if (o === "dry_run") return "ask";
  return "muted";
}

export const REASON_LABELS: Record<JobFire["reason"], string> = {
  cron: "Schedule",
  once: "Once",
  prompt: "Prompt answer",
  store: "Store change",
  webhook: "Webhook",
  manual: "Run now",
  catch_up: "Catch-up",
};

/** `YYYY-MM-DD HH:mm` in a zone (the job's), or "—". */
export function localTime(iso: string | null | undefined, tz: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`;
}

/** A zone's short name for a time ("IST", "GMT+5:30"), for labels. */
export function zoneName(tz: string, at: Date = new Date()): string {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "short" }).formatToParts(at).find((p) => p.type === "timeZoneName")?.value ?? tz;
  } catch {
    return tz;
  }
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "—";
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
  return `${Math.round(ms / 60_000)} min`;
}

// ── the list ────────────────────────────────────────────────

export interface JobListRow {
  id: string;
  name: string;
  /** "Every weekday at 09:00 · 2 entries" etc. */
  when: string;
  next: string;
  last: { label: string; tone: Tone } | null;
  state: "on" | "off" | "paused";
  pausedWhy: string | null;
  /** The secrets the job has, by name. */
  secretCount: number;
}

export function jobRow(j: Job): JobListRow {
  const cron = j.spec.triggers.filter((t) => t.kind === "cron");
  const when = cron.length === 1 ? describeCron((cron[0] as { expr: string }).expr) : cron.length > 1 ? `${cron.length} schedule entries` : triggerSummary(j);
  return {
    id: j.id,
    name: j.name,
    when,
    next: j.nextAt && j.enabled && !j.pausedReason ? `${localTime(j.nextAt, j.tz)} ${zoneName(j.tz, new Date(j.nextAt))}` : "—",
    last: j.lastOutcome ? { label: OUTCOME_LABELS[j.lastOutcome] ?? j.lastOutcome, tone: outcomeTone(j.lastOutcome) } : null,
    state: j.pausedReason ? "paused" : j.enabled ? "on" : "off",
    pausedWhy: j.pausedReason === "failures" ? "paused after repeated failures" : j.pausedReason ? "paused" : null,
    secretCount: j.secrets.length,
  };
}

function triggerSummary(j: Job): string {
  const kinds = [...new Set(j.spec.triggers.map((t) => t.kind))];
  if (!kinds.length) return "Run now only";
  return kinds.map((k) => (k === "once" ? "once" : k === "manual" ? "Run now" : `on ${k}`)).join(", ");
}

/** The count line against the plan: "2 of 3 jobs". */
export function countLine(jobs: readonly Job[], limits: JobPlanLimits | null): string {
  const n = jobs.length;
  const of = limits?.jobsPerAgent;
  return of === null || of === undefined ? `${n} job${n === 1 ? "" : "s"}` : `${n} of ${of} job${of === 1 ? "" : "s"}`;
}

// ── the cron helper ─────────────────────────────────────────

export const CRON_PRESETS: ReadonlyArray<{ label: string; expr: string }> = [
  { label: "Every hour", expr: "0 * * * *" },
  { label: "Every day at 09:00", expr: "0 9 * * *" },
  { label: "Weekdays at 09:00", expr: "0 9 * * 1-5" },
  { label: "Twice a day (09:00, 17:00)", expr: "0 9,17 * * *" },
  { label: "Mondays at 08:30", expr: "30 8 * * 1" },
  { label: "First of the month at 10:00", expr: "0 10 1 * *" },
];

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const two = (n: number) => String(n).padStart(2, "0");

/**
 * A cron expression in words when it is a common shape ("Every day at
 * 09:00 and 11:00", "Weekdays at 09:00", "Every 15 minutes"); otherwise the
 * expression itself. The server is the judge of validity.
 */
export function describeCron(expr: string): string {
  const e = expr.trim();
  const aliases: Record<string, string> = { "@hourly": "Every hour", "@daily": "Every day at 00:00", "@weekly": "Sundays at 00:00", "@monthly": "The 1st of every month at 00:00" };
  if (aliases[e]) return aliases[e];
  const f = e.split(/\s+/);
  if (f.length !== 5) return e;
  const [min, hour, dom, mon, dow] = f as [string, string, string, string, string];
  const step = /^\*\/(\d+)$/;
  if (hour === "*" && dom === "*" && mon === "*" && dow === "*") {
    if (min === "*") return "Every minute";
    const s = step.exec(min);
    if (s) return `Every ${s[1]} minutes`;
    if (/^\d+$/.test(min)) return min === "0" ? "Every hour" : `Every hour at :${two(Number(min))}`;
    return e;
  }
  if (!/^\d+$/.test(min) || !/^\d+(,\d+)*$/.test(hour) || mon !== "*") {
    const s = step.exec(hour);
    if (s && /^\d+$/.test(min) && dom === "*" && mon === "*" && dow === "*") return `Every ${s[1]} hours at :${two(Number(min))}`;
    return e;
  }
  const times = hour.split(",").map((h) => `${two(Number(h))}:${two(Number(min))}`);
  const at = times.length === 1 ? times[0]! : `${times.slice(0, -1).join(", ")} and ${times[times.length - 1]}`;
  if (dom === "*" && dow === "*") return `Every day at ${at}`;
  if (dom === "*") {
    if (dow === "1-5") return `Weekdays at ${at}`;
    if (dow === "0,6" || dow === "6,0") return `Weekends at ${at}`;
    if (/^[0-7](,[0-7])*$/.test(dow)) {
      const days = dow.split(",").map((d) => `${DAY_NAMES[Number(d) % 7]}s`);
      return `${days.join(" and ")} at ${at}`;
    }
    return e;
  }
  if (dow === "*" && /^\d+$/.test(dom)) return `Day ${dom} of every month at ${at}`;
  return e;
}

// ── the editor ──────────────────────────────────────────────

export interface ScheduleRow {
  /** jt_… when saved. */
  id?: string;
  expr: string;
  label: string;
}

export interface JobForm {
  name: string;
  description: string;
  tz: string;
  enabled: boolean;
  schedule: ScheduleRow[];
  /** What the job does: call a URL, or run the agent (JB-12). */
  actionKind: "http" | "agent";
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  url: string;
  /** One "Name: value" per line. */
  headers: string;
  body: string;
  contentType: "application/json" | "text/plain";
  timeoutSeconds: string;
  /** "2xx", or a comma list: "200, 202, 4xx". */
  success: string;
  capture: HttpCapture[];
  sign: boolean;
  overlap: "skip" | "queue" | "allow";
  /** 0 = no retries. */
  retries: string;
  backoffSeconds: string;
  catchUp: "latest" | "none" | "all";
  catchUpWindow: string;
  pauseAfterFailures: string;
  dryRunDefault: boolean;
  /** JSON object. */
  params: string;
  // The agent action (JB-12, design §3.3).
  /** The prompt template: {{fire.date}}, {{params.x}}, {{fire.events}}… */
  prompt: string;
  /** A Slack channel id; empty = a silent run, nothing posted. */
  channel: string;
  thread: "new" | "per_job";
  /** Where the final reply is written; both empty = not written. */
  outputStore: string;
  outputKey: string;
  /** Empty = the agent's own limit. */
  maxSteps: string;
  maxMinutes: string;
  approvalTimeoutMinutes: string;
  /**
   * What this editor does not edit, kept as it is on save (JB-10): triggers
   * other than cron (webhook, prompt, store, once, made through the API or
   * MCP) and a relay action.
   */
  keptTriggers?: JobTrigger[];
  keptAction?: JobAction;
}

export function emptyForm(tz = defaultZone()): JobForm {
  return {
    name: "",
    description: "",
    tz,
    enabled: true,
    schedule: [{ expr: "0 9 * * 1-5", label: "" }],
    actionKind: "http",
    method: "POST",
    url: "https://",
    headers: "",
    body: "",
    contentType: "application/json",
    timeoutSeconds: "15",
    success: "2xx",
    capture: [],
    sign: false,
    overlap: "skip",
    retries: "0",
    backoffSeconds: "60",
    catchUp: "latest",
    catchUpWindow: "60",
    pauseAfterFailures: "5",
    dryRunDefault: false,
    params: "{}",
    prompt: "",
    channel: "",
    thread: "new",
    outputStore: "",
    outputKey: "",
    maxSteps: "",
    maxMinutes: "10",
    approvalTimeoutMinutes: "60",
  };
}

export function defaultZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function formFromJob(j: Job): JobForm {
  const f = emptyForm(j.tz);
  const a = j.spec.action;
  const p = j.spec.policy;
  const base: JobForm = {
    ...f,
    name: j.name,
    description: j.description ?? "",
    enabled: j.enabled,
    schedule: j.spec.triggers.filter((t) => t.kind === "cron").map((t) => ({ ...(t.id ? { id: t.id } : {}), expr: (t as { expr: string }).expr, label: (t as { label?: string }).label ?? "" })),
    overlap: p.overlap,
    retries: p.retry === "none" ? "0" : String(p.retry.attempts),
    backoffSeconds: p.retry === "none" ? "60" : String(p.retry.backoff_seconds),
    catchUp: p.catch_up,
    catchUpWindow: String(p.catch_up_window),
    pauseAfterFailures: String(p.pause_after_failures),
    dryRunDefault: p.dry_run,
    params: JSON.stringify(j.spec.params ?? {}, null, 2),
    keptTriggers: j.spec.triggers.filter((t) => t.kind !== "cron" && t.kind !== "manual"),
    ...(a.kind === "relay" ? { keptAction: a } : {}),
  };
  if (a.kind === "agent") {
    return {
      ...base,
      actionKind: "agent",
      prompt: a.prompt,
      channel: a.channel ?? "",
      thread: a.thread,
      outputStore: a.output?.store ?? "",
      outputKey: a.output?.key ?? "",
      maxSteps: a.max_steps === undefined ? "" : String(a.max_steps),
      maxMinutes: String(a.max_minutes),
      approvalTimeoutMinutes: String(a.approval_timeout_minutes),
    };
  }
  if (a.kind !== "http") return base;
  return {
    ...base,
    method: a.method,
    url: a.url,
    headers: Object.entries(a.headers).map(([k, v]) => `${k}: ${v}`).join("\n"),
    body: a.body ?? "",
    contentType: a.content_type,
    timeoutSeconds: String(a.timeout_seconds),
    success: a.success.join(", "),
    capture: a.capture.map((c) => ({ ...c })),
    sign: a.sign,
  };
}

export type FormResult = { ok: true; request: CreateJobRequest } | { ok: false; field: string; message: string };

const fail = (field: string, message: string): FormResult => ({ ok: false, field, message });

function intIn(raw: string, lo: number, hi: number): number | null {
  if (!/^\d+$/.test(raw.trim())) return null;
  const n = Number(raw.trim());
  return n >= lo && n <= hi ? n : null;
}

/** "Name: value" lines → headers. */
export function parseHeaders(text: string): { ok: true; headers: Record<string, string> } | { ok: false; line: number; message: string } {
  const headers: Record<string, string> = {};
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    const at = line.indexOf(":");
    if (at <= 0) return { ok: false, line: i + 1, message: `line ${i + 1}: write a header as Name: value` };
    const name = line.slice(0, at).trim();
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/.test(name)) return { ok: false, line: i + 1, message: `line ${i + 1}: "${name}" is not a header name` };
    headers[name] = line.slice(at + 1).trim();
  }
  return { ok: true, headers };
}

/** The editor's form as the API's create (or full update) request, or the first field to fix. */
export function requestFromForm(f: JobForm): FormResult {
  const name = f.name.trim();
  if (!JOB_NAME_RE.test(name)) return fail("name", "A name is a lowercase letter, then lowercase letters, digits, _ or - (up to 40).");
  const http = !f.keptAction && f.actionKind === "http";
  const agent = !f.keptAction && f.actionKind === "agent" ? agentAction(f) : null;
  if (agent && "field" in agent) return fail(agent.field, agent.message);
  if (http && (!f.url.trim().startsWith("https://") || f.url.trim() === "https://")) return fail("url", "The URL must start with https:// and name a host.");
  const headers = http ? parseHeaders(f.headers) : ({ ok: true, headers: {} } as const);
  if (!headers.ok) return fail("headers", headers.message);
  for (const [i, row] of f.schedule.entries()) {
    if (!row.expr.trim()) return fail(`schedule.${i}`, "Write a cron expression or remove the entry.");
  }
  const timeout = http ? intIn(f.timeoutSeconds, 1, 30) : 15;
  if (timeout === null) return fail("timeoutSeconds", "The timeout is 1–30 seconds.");
  const success: Array<number | "2xx" | "3xx" | "4xx" | "5xx"> = [];
  for (const raw of f.success.split(",").map((s) => s.trim()).filter(Boolean)) {
    if (/^[2-5]xx$/i.test(raw)) success.push(raw.toLowerCase() as "2xx");
    else if (/^\d{3}$/.test(raw)) success.push(Number(raw));
    else return fail("success", `"${raw}" is not a status code or class (2xx).`);
  }
  if (http && !success.length) return fail("success", "Name at least one success code, or 2xx.");
  for (const [i, c] of f.capture.entries()) {
    if (!/^[a-z][a-z0-9_]{0,39}$/.test(c.name)) return fail(`capture.${i}`, "A capture name is lowercase letters, digits and _.");
    if (!/^\$(\.[A-Za-z0-9_-]+|\[\d+\])*$/.test(c.path)) return fail(`capture.${i}`, "A capture path looks like $.a.b or $.items[0].id.");
  }
  const retries = intIn(f.retries, 0, 5);
  if (retries === null) return fail("retries", "Retries are 0–5.");
  const backoff = intIn(f.backoffSeconds, 30, 3600);
  if (retries > 0 && backoff === null) return fail("backoffSeconds", "The backoff is 30–3600 seconds.");
  const window = intIn(f.catchUpWindow, 1, 1440);
  if (window === null) return fail("catchUpWindow", "The catch-up window is 1–1440 minutes.");
  const pauseAfter = intIn(f.pauseAfterFailures, 1, 100);
  if (pauseAfter === null) return fail("pauseAfterFailures", "Pause after 1–100 failures.");
  let params: Record<string, unknown>;
  try {
    const v = JSON.parse(f.params.trim() || "{}") as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) return fail("params", "Params are a JSON object.");
    params = v as Record<string, unknown>;
  } catch {
    return fail("params", "Params are not valid JSON.");
  }
  const body = f.method === "GET" ? undefined : f.body.trim() ? f.body : undefined;
  return {
    ok: true,
    request: {
      name,
      ...(f.description.trim() ? { description: f.description.trim() } : {}),
      enabled: f.enabled,
      tz: f.tz,
      triggers: [
        ...f.schedule.map((r) => ({ ...(r.id ? { id: r.id } : {}), kind: "cron" as const, expr: r.expr.trim(), ...(r.label.trim() ? { label: r.label.trim() } : {}) })),
        ...(f.keptTriggers ?? []),
      ],
      action: f.keptAction ?? (agent ? agent.action : {
        kind: "http",
        method: f.method,
        url: f.url.trim(),
        headers: headers.headers,
        ...(body !== undefined ? { body } : {}),
        content_type: f.contentType,
        timeout_seconds: timeout,
        success,
        capture: f.capture,
        sign: f.sign,
      }),
      policy: {
        overlap: f.overlap,
        retry: retries === 0 ? "none" : { attempts: retries, backoff_seconds: backoff ?? 60 },
        catch_up: f.catchUp,
        catch_up_window: window,
        pause_after_failures: pauseAfter,
        dry_run: f.dryRunDefault,
      },
      params,
    },
  };
}

const CHANNEL_RE = /^[CGD][A-Z0-9]{2,20}$/;
const STORE_RE = /^[a-z][a-z0-9_-]{0,39}$/;

/** The agent action from the form, or the first field to fix (the spec's own bounds, design §3.3). */
function agentAction(f: JobForm): { action: AgentAction } | { field: string; message: string } {
  const prompt = f.prompt.trim();
  if (!prompt) return { field: "prompt", message: "Write what the agent should do." };
  if (prompt.length > 16 * 1024) return { field: "prompt", message: "The prompt is at most 16 KB." };
  const channel = f.channel.trim();
  if (channel && !CHANNEL_RE.test(channel)) return { field: "channel", message: "A channel is a Slack channel id, like C0123ABCD; leave it empty for a silent run." };
  const store = f.outputStore.trim();
  const key = f.outputKey.trim();
  if (store || key) {
    if (!STORE_RE.test(store)) return { field: "outputStore", message: "A store name is a lowercase letter, then lowercase letters, digits, _ or -." };
    if (!key || key.length > 256) return { field: "outputKey", message: "Name the key the reply is written to, like digests/{{fire.date}}." };
  }
  const steps = f.maxSteps.trim() ? intIn(f.maxSteps, 1, 50) : undefined;
  if (steps === null) return { field: "maxSteps", message: "Steps are 1–50, or empty for the agent's own limit." };
  const minutes = intIn(f.maxMinutes, 1, 30);
  if (minutes === null) return { field: "maxMinutes", message: "A run is 1–30 minutes." };
  const approval = intIn(f.approvalTimeoutMinutes, 1, 1440);
  if (approval === null) return { field: "approvalTimeoutMinutes", message: "An approval waits 1–1440 minutes." };
  return {
    action: {
      kind: "agent",
      prompt,
      ...(channel ? { channel } : {}),
      thread: channel ? f.thread : "new",
      ...(store ? { output: { store, key } } : {}),
      ...(steps !== undefined ? { max_steps: steps } : {}),
      max_minutes: minutes,
      approval_timeout_minutes: approval,
    },
  };
}

/** The secret names the headers use ({{secret.NAME}}), as typed. */
export function headerSecretNames(headers: string): string[] {
  const out = new Set<string>();
  for (const m of headers.matchAll(/\{\{\s*secret\.([A-Za-z0-9_]+)\s*\}\}/g)) out.add(m[1]!);
  return [...out];
}

// ── secrets: write-only ─────────────────────────────────────

export interface SecretField {
  name: string;
  /** Set, by whom and when (a viewer sees only that it is set). */
  set: boolean;
  detail: string | null;
  /** Used by the headers (or by signing). */
  used: boolean;
}

/**
 * One field per secret the job has or its headers use; never a value. The
 * value input is always empty: typing replaces the secret, a clear button
 * removes it.
 */
export function secretFields(job: Pick<Job, "secrets"> | null, headers: string, sign: boolean, canWrite: boolean): SecretField[] {
  const used = new Set(headerSecretNames(headers));
  if (sign) used.add("SIGNING_SECRET");
  const names = new Set<string>([...used, ...(job?.secrets.map((s) => s.name) ?? [])]);
  return [...names].sort().map((name) => {
    const s = job?.secrets.find((x) => x.name === name);
    return {
      name,
      set: Boolean(s),
      detail: s && canWrite && s.setBy && s.setAt ? `set by ${actorLabel(s.setBy)} on ${s.setAt.slice(0, 10)}` : null,
      used: used.has(name),
    };
  });
}

export function checkSecretName(name: string): string | null {
  return JOB_SECRET_NAME_RE.test(name) ? null : "A secret name is capital letters, digits and _ (up to 40), starting with a letter.";
}

export function actorLabel(by: string | null | undefined): string {
  if (!by) return "the schedule";
  if (by.startsWith("user:")) return "a person";
  if (by.startsWith("mcp:")) return "an MCP client";
  if (by.startsWith("key:") || by.startsWith("apikey:")) return "an API key";
  return by;
}

// ── Test and Run now ────────────────────────────────────────

export interface PreviewView {
  next: Array<{ local: string; labels: string }>;
  request: { line: string; headers: string[]; body: string | null } | null;
  error: string | null;
  secrets: string[];
}

export function previewView(p: JobPreview): PreviewView {
  return {
    next: p.next.map((n) => ({ local: `${n.local} ${zoneName(p.tz, new Date(n.at))}`, labels: n.labels.join(", ") })),
    request: p.request
      ? {
          line: `${p.request.method} ${p.request.url}`,
          headers: Object.entries(p.request.headers).map(([k, v]) => `${k}: ${v}`),
          body: p.request.body,
        }
      : null,
    error: p.error ?? null,
    secrets: p.secrets,
  };
}

/** Run now's body: params from the dialog's JSON, and dry run. */
export function runBody(paramsText: string, dryRun: boolean): { ok: true; body: { params?: Record<string, unknown>; dry_run?: boolean } } | { ok: false; message: string } {
  const t = paramsText.trim();
  let params: Record<string, unknown> | undefined;
  if (t && t !== "{}") {
    try {
      const v = JSON.parse(t) as unknown;
      if (!v || typeof v !== "object" || Array.isArray(v)) return { ok: false, message: "Params are a JSON object." };
      params = v as Record<string, unknown>;
    } catch {
      return { ok: false, message: "Params are not valid JSON." };
    }
  }
  return { ok: true, body: { ...(params ? { params } : {}), ...(dryRun ? { dry_run: true } : {}) } };
}

// ── the history ─────────────────────────────────────────────

export interface FireRowView {
  id: string;
  when: string;
  reason: string;
  labels: string;
  outcome: { label: string; tone: Tone };
  status: string;
  duration: string;
  attempt: string | null;
  /** Captured values that are https:// URLs, shown as links. */
  links: Array<{ name: string; href: string }>;
  /** The other captured values, as text. */
  values: Array<{ name: string; text: string }>;
  excerpt: string | null;
  error: string | null;
  by: string | null;
  /** The agent run (run_…) this fire started: its trace opens from the row (JB-12). */
  runId: string | null;
}

export function fireRow(f: JobFire, tz: string): FireRowView {
  const links: FireRowView["links"] = [];
  const values: FireRowView["values"] = [];
  for (const [name, v] of Object.entries(f.captured ?? {})) {
    if (typeof v === "string" && /^https:\/\/[^\s]+$/.test(v)) links.push({ name, href: v });
    else values.push({ name, text: typeof v === "string" ? v : JSON.stringify(v) });
  }
  return {
    id: f.id,
    when: localTime(f.startedAt, tz),
    reason: REASON_LABELS[f.reason] ?? f.reason,
    labels: f.labels.join(", "),
    outcome: { label: OUTCOME_LABELS[f.outcome] ?? f.outcome, tone: outcomeTone(f.outcome) },
    status: f.httpStatus === null ? "—" : String(f.httpStatus),
    duration: formatDuration(f.durationMs),
    attempt: f.attempt > 1 ? `attempt ${f.attempt}` : null,
    links,
    values,
    excerpt: f.responseExcerpt,
    error: f.error,
    by: f.reason === "manual" ? actorLabel(f.by) : null,
    runId: f.runId,
  };
}

// ── what a person may do ────────────────────────────────────

export interface JobControls {
  create: boolean;
  edit: boolean;
  run: boolean;
  toggle: boolean;
  secrets: boolean;
  /** Test (preview) is open to anyone who can read; a viewer's has no request. */
  test: boolean;
}

export function jobControls(canWrite: boolean): JobControls {
  return { create: canWrite, edit: canWrite, run: canWrite, toggle: canWrite, secrets: canWrite, test: true };
}

/** An API refusal in the editor's words: the field it names, and the message. */
export function apiErrorLine(e: { code: string; message: string; details?: unknown }): { field: string | null; message: string } {
  const details = (e.details ?? {}) as { fields?: Record<string, string[]>; limit?: string };
  if (e.code === "precondition_failed") return { field: null, message: "Someone else changed this job since you opened it. Reload it to see their change." };
  if (e.code === "quota_exceeded") return { field: null, message: `${e.message}${details.limit ? ` (${details.limit})` : ""}` };
  const fields = details.fields ? Object.entries(details.fields) : [];
  if (fields.length) {
    const [field, msgs] = fields[0]!;
    return { field, message: `${field}: ${msgs.join("; ")}` };
  }
  return { field: null, message: e.message };
}
