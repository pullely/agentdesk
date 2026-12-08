import {
  JOB_MAX_CAPTURES,
  JOB_MAX_TRIGGERS,
  JOB_NAME_RE,
  JOB_SECRET_NAME_RE,
  type JobAction,
  type JobPolicy,
  type JobSpec,
  type JobTrigger,
} from "@saas/contracts/jobs";
import { z } from "zod";

import { CronError, minGapMinutes, parseCron } from "./cron";
import { checkJobUrl } from "./net";
import { checkTemplate, checkUrlTemplate, secretRefs, TemplateError } from "./template";
import { isValidTimeZone } from "./tz";

// agentdesk-agent-jobs JB-2: the job spec (design §1–§6), validated with zod
// and then with the checks zod cannot express (cron, templates, URLs).

export class JobSpecError extends Error {
  constructor(
    message: string,
    readonly path: string,
  ) {
    super(path ? `${path}: ${message}` : message);
    this.name = "JobSpecError";
  }
}

const label = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,39}$/, "a label is 1–40 letters, digits, _ . : -");
const params = z.record(z.string(), z.unknown());
const triggerId = z.string().regex(/^jt_[A-Za-z0-9]{6,32}$/).optional();
const debounce = z.number().int().min(0).max(300).optional();

const triggerSchema = z.discriminatedUnion("kind", [
  z.object({ id: triggerId, kind: z.literal("cron"), expr: z.string().min(1).max(120), label: label.optional(), params: params.optional() }).strict(),
  z.object({ id: triggerId, kind: z.literal("once"), at: z.string().min(1).max(40), label: label.optional() }).strict(),
  z
    .object({
      id: triggerId,
      kind: z.literal("prompt"),
      choices: z.array(z.string().min(1).max(100)).max(20).optional(),
      prompts: z.union([z.literal("own"), z.array(z.string().regex(/^mpr_[A-Za-z0-9]+$/)).min(1).max(20)]).optional(),
      asked_by: z.string().min(1).max(80).optional(),
      debounce_seconds: debounce,
    })
    .strict(),
  z
    .object({
      id: triggerId,
      kind: z.literal("store"),
      store: z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/),
      prefix: z.string().max(256).optional(),
      ops: z.array(z.enum(["put", "update", "delete", "expire"])).min(1).max(4),
      where: z
        .array(z.object({ path: z.string().min(1).max(200), op: z.string().min(1).max(20), value: z.unknown().optional() }).strict())
        .max(3)
        .optional(),
      debounce_seconds: debounce,
    })
    .strict(),
  z.object({ id: triggerId, kind: z.literal("webhook") }).strict(),
  z.object({ id: triggerId, kind: z.literal("manual") }).strict(),
]);

const FORBIDDEN_HEADERS = new Set([
  "host",
  "content-length",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "user-agent",
  "idempotency-key",
  "x-agentdesk-job",
  "x-agentdesk-fire",
  "x-agentdesk-signature",
]);

const successCode = z.union([z.number().int().min(100).max(599), z.enum(["2xx", "3xx", "4xx", "5xx"])]);

const httpSchema = z
  .object({
    kind: z.literal("http"),
    method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).default("POST"),
    url: z.string().min(1).max(2048),
    headers: z.record(z.string().regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/, "not a valid header name"), z.string().max(4096)).default({}),
    body: z.string().max(16 * 1024).optional(),
    content_type: z.enum(["application/json", "text/plain"]).default("application/json"),
    timeout_seconds: z.number().int().min(1).max(30).default(15),
    success: z.array(successCode).min(1).max(20).default(["2xx"]),
    capture: z
      .array(z.object({ name: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/), path: z.string().regex(/^\$(\.[A-Za-z0-9_-]+|\[\d+\])*$/, "a JSON path like $.a.b or $.items[0].id") }).strict())
      .max(JOB_MAX_CAPTURES)
      .default([]),
    sign: z.boolean().default(false),
  })
  .strict();

const relaySchema = z
  .object({
    kind: z.literal("relay"),
    relay: z.union([z.literal("latest"), z.string().regex(/^rly_[A-Za-z0-9]+$/)]),
    text: z.string().max(2000).optional(),
  })
  .strict();

const agentSchema = z
  .object({
    kind: z.literal("agent"),
    prompt: z.string().min(1).max(16 * 1024),
    channel: z.string().regex(/^[CGD][A-Z0-9]{2,20}$/, "a Slack channel id").optional(),
    thread: z.enum(["new", "per_job"]).default("new"),
    output: z.object({ store: z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/), key: z.string().min(1).max(256) }).strict().optional(),
    max_steps: z.number().int().min(1).max(50).optional(),
    max_minutes: z.number().int().min(1).max(30).default(10),
    approval_timeout_minutes: z.number().int().min(1).max(1440).default(60),
  })
  .strict();

const actionSchema = z.discriminatedUnion("kind", [httpSchema, relaySchema, agentSchema]);

const policySchema = z
  .object({
    overlap: z.enum(["skip", "queue", "allow"]).default("skip"),
    retry: z
      .union([z.literal("none"), z.object({ attempts: z.number().int().min(1).max(5), backoff_seconds: z.number().int().min(30).max(3600).default(60) }).strict()])
      .default("none"),
    catch_up: z.enum(["latest", "none", "all"]).default("latest"),
    catch_up_window: z.number().int().min(1).max(24 * 60).default(60),
    max_chain: z.number().int().min(0).max(10).default(0),
    pause_after_failures: z.number().int().min(1).max(100).default(5),
    dry_run: z.boolean().default(false),
  })
  .strict();

const specSchema = z
  .object({
    triggers: z.array(triggerSchema).max(JOB_MAX_TRIGGERS).default([]),
    action: actionSchema,
    policy: policySchema.prefault({}),
    params: params.default({}),
  })
  .strict();

function zodPath(path: ReadonlyArray<PropertyKey>): string {
  return path.map((p) => (typeof p === "number" ? `[${p}]` : `.${String(p)}`)).join("").replace(/^\./, "");
}

/**
 * Validate a job spec ({triggers, action, policy?, params?}), filling the
 * defaults. Throws JobSpecError naming the field.
 */
export function parseJobSpec(input: unknown): JobSpec {
  const r = specSchema.safeParse(input);
  if (!r.success) {
    const issue = r.error.issues[0]!;
    throw new JobSpecError(issue.message, zodPath(issue.path));
  }
  const spec = r.data as unknown as JobSpec;
  // The implicit manual trigger is not stored.
  spec.triggers = spec.triggers.filter((t) => t.kind !== "manual");
  spec.triggers.forEach((t, i) => checkTrigger(t, `triggers[${i}]`));
  checkAction(spec.action);
  if (JSON.stringify(spec.params).length > 8 * 1024) throw new JobSpecError("params are at most 8 KB of JSON", "params");
  return spec;
}

function checkTrigger(t: JobTrigger, path: string): void {
  if (t.kind === "cron") {
    try {
      parseCron(t.expr);
    } catch (e) {
      if (e instanceof CronError) throw new JobSpecError(e.message, `${path}.expr`);
      throw e;
    }
  } else if (t.kind === "once") {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(t.at) || Number.isNaN(Date.parse(t.at))) {
      throw new JobSpecError("an ISO time with an offset, like 2026-12-09T09:00:00+05:30", `${path}.at`);
    }
  }
}

function tpl(src: string, place: "header" | "body" | "url" | "text", path: string): void {
  try {
    if (place === "url") checkUrlTemplate(src);
    checkTemplate(src, place);
  } catch (e) {
    if (e instanceof TemplateError) throw new JobSpecError(e.message, path);
    throw e;
  }
}

function checkAction(a: JobAction): void {
  if (a.kind === "http") {
    tpl(a.url, "url", "action.url");
    const fixed = a.url.includes("{{") ? a.url.slice(0, a.url.indexOf("{{")) + "x" : a.url;
    const u = checkJobUrl(fixed);
    if (!u.ok) throw new JobSpecError(u.reason, "action.url");
    for (const [name, value] of Object.entries(a.headers)) {
      if (FORBIDDEN_HEADERS.has(name.toLowerCase())) throw new JobSpecError(`the ${name} header is set by agentdesk or not allowed`, `action.headers.${name}`);
      tpl(value, "header", `action.headers.${name}`);
      for (const s of secretRefs(value)) {
        if (!JOB_SECRET_NAME_RE.test(s)) throw new JobSpecError(`"${s}" is not a secret name (A-Z, 0-9, _)`, `action.headers.${name}`);
      }
    }
    if (a.body !== undefined) tpl(a.body, a.content_type === "application/json" ? "body" : "text", "action.body");
    if (a.method === "GET" && a.body) throw new JobSpecError("a GET request has no body", "action.body");
  } else if (a.kind === "relay") {
    if (a.text !== undefined) tpl(a.text, "text", "action.text");
  } else {
    tpl(a.prompt, "text", "action.prompt");
    if (a.output) tpl(a.output.key, "text", "action.output.key");
  }
}

/** The secret names an action's headers read. */
export function specSecretRefs(spec: JobSpec): string[] {
  if (spec.action.kind !== "http") return [];
  const out = new Set<string>();
  for (const v of Object.values(spec.action.headers)) for (const s of secretRefs(v)) out.add(s);
  return [...out];
}

export function checkJobName(name: unknown): string {
  if (typeof name !== "string" || !JOB_NAME_RE.test(name)) {
    throw new JobSpecError("a job name is 1–40 lowercase letters, digits, _ and -, starting with a letter", "name");
  }
  return name;
}

export function checkSecretName(name: unknown): string {
  if (typeof name !== "string" || !JOB_SECRET_NAME_RE.test(name)) {
    throw new JobSpecError("a secret name is 1–40 capital letters, digits and _, starting with a letter", "name");
  }
  return name;
}

export function checkTimeZone(tz: unknown): string {
  if (!isValidTimeZone(tz)) throw new JobSpecError("not an IANA time zone, like Asia/Kolkata", "tz");
  return tz;
}

/**
 * The plan's minimum gap between fires (design §2.1): the cron entries
 * together may not fire more often than `minMinutes`. Throws naming the limit.
 */
export function checkMinInterval(spec: Pick<JobSpec, "triggers">, tz: string, minMinutes: number | null, now = Date.now()): void {
  if (!minMinutes || minMinutes <= 1) return;
  const exprs = spec.triggers.filter((t) => t.kind === "cron").map((t) => (t as { expr: string }).expr);
  if (!exprs.length) return;
  const gap = minGapMinutes(exprs, tz, now, 300);
  if (gap < minMinutes) {
    throw new JobSpecError(
      `these schedules fire ${gap} minute${gap === 1 ? "" : "s"} apart; the plan's limit.job_min_interval_minutes is ${minMinutes}`,
      "triggers",
    );
  }
}

export const DEFAULT_POLICY: JobPolicy = policySchema.parse({}) as JobPolicy;
