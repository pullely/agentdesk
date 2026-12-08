import type { HttpAction, JobRetry } from "@saas/contracts/jobs";

import { checkJobUrl, checkResolved, hostAllowed, resolveHost, type Fetcher } from "./net";
import { renderHttpRequest, secretPlaceholder } from "./request";
import { secretRefs, TemplateError } from "./template";

// agentdesk-agent-jobs JB-5: the http action's sender (design §3.1, §5).
// One attempt: render the request with the job's secrets, refuse it before
// connecting if the URL, the org's host allow-list or the resolved
// addresses forbid it, send it without following redirects, and keep what
// the history shows: status, time, the first 4 KB of the body and the
// captured values, with every secret value redacted. Retries are the
// caller's (the AgentJobs alarm): an attempt only says whether it may be
// retried.

export const JOBS_USER_AGENT = "agentdesk-jobs/1";
/** The response body kept on the fire. */
export const EXCERPT_BYTES = 4096;
/** The most of a response read, to parse it for captures. */
export const RESPONSE_READ_MAX = 256 * 1024;
/** The org setting (config_settings, organization scope) holding the host allow-list. */
export const JOBS_ALLOWLIST_SETTING = "jobs.http_allowed_hosts";
/** The job secret used for X-Agentdesk-Signature when `sign` is on. */
export const JOBS_SIGNING_SECRET = "SIGNING_SECRET";

export interface HttpIds {
  /** Public ids, sent as X-Agentdesk-Job and X-Agentdesk-Fire; the fire's is the Idempotency-Key. */
  jobId: string;
  fireId: string;
}

export interface SendOptions {
  /** The outbound fetch. */
  fetch: Fetcher;
  /** Resolves a hostname to addresses; defaults to DNS-over-HTTPS through `fetch`. */
  resolve?: (host: string) => Promise<string[]>;
  /** The org's host allow-list; empty or null means any public host. */
  allowList?: readonly string[] | null;
  /** The job's secrets, NAME → value. */
  secrets: Record<string, string>;
  /** The template variables without `secret` (fireVars). */
  vars: Record<string, unknown>;
  ids: HttpIds;
  /** The clock (ms). */
  now?: () => number;
}

export type AttemptOutcome = "succeeded" | "failed" | "timed_out";

export interface AttemptResult {
  outcome: AttemptOutcome;
  /** True if a request was sent (false: refused before connecting). */
  sent: boolean;
  /** May another attempt be made (network error, timeout, 429, 5xx)? */
  retryable: boolean;
  /** The server's Retry-After, in ms, when it sent one. */
  retryAfterMs: number | null;
  httpStatus: number | null;
  durationMs: number;
  responseExcerpt: string | null;
  captured: Record<string, unknown> | null;
  error: string | null;
}

/** Is a status one of the action's success codes ("2xx", 201, …)? */
export function isSuccess(status: number, success: HttpAction["success"]): boolean {
  return success.some((c) => (typeof c === "number" ? c === status : Math.floor(status / 100) === Number(c[0])));
}

/** The statuses a retry may follow (design §5): 429 and 5xx. */
export function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

/**
 * The wait before attempt `next` (2, 3, …): backoff_seconds doubled per
 * attempt, at least the server's Retry-After, at most an hour.
 */
export function retryDelayMs(retry: JobRetry, next: number, retryAfterMs: number | null = null): number {
  const base = retry.backoff_seconds * 1000 * 2 ** Math.max(0, next - 2);
  return Math.min(Math.max(base, retryAfterMs ?? 0), 3600_000);
}

/** How many attempts a policy allows in all: one, plus `attempts` retries. */
export function maxAttempts(retry: JobRetry | "none" | undefined): number {
  return !retry || retry === "none" ? 1 : 1 + retry.attempts;
}

/** Every secret value replaced by its placeholder. Values under 4 characters are left (too likely to match by chance). */
export function redactSecrets(text: string, secrets: Record<string, string>): string {
  let out = text;
  const entries = Object.entries(secrets)
    .filter(([, v]) => typeof v === "string" && v.length >= 4)
    .sort((a, b) => b[1].length - a[1].length);
  for (const [name, value] of entries) out = out.split(value).join(secretPlaceholder(name));
  return out;
}

function redactDeep(v: unknown, secrets: Record<string, string>): unknown {
  if (typeof v === "string") return redactSecrets(v, secrets);
  if (Array.isArray(v)) return v.map((x) => redactDeep(x, secrets));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactDeep(x, secrets)]));
  return v;
}

/** A JSON path ($.a.b, $.items[0].id) read from a value; undefined if absent. */
export function readJsonPath(value: unknown, path: string): unknown {
  const steps = path.slice(1).match(/\.[A-Za-z0-9_-]+|\[\d+\]/g) ?? [];
  let cur: unknown = value;
  for (const s of steps) {
    if (cur === null || cur === undefined) return undefined;
    if (s.startsWith("[")) {
      if (!Array.isArray(cur)) return undefined;
      cur = cur[Number(s.slice(1, -1))];
    } else {
      if (typeof cur !== "object" || Array.isArray(cur)) return undefined;
      const key = s.slice(1);
      cur = Object.prototype.hasOwnProperty.call(cur, key) ? (cur as Record<string, unknown>)[key] : undefined;
    }
  }
  return cur;
}

/** HMAC-SHA256 over `${timestamp}.${body}`, as `sha256=<hex>`: the outgoing-webhook scheme. */
export async function signBody(secret: string, timestamp: string, body: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(`${timestamp}.${body}`)));
  return `sha256=${Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** The org allow-list from its setting value: a JSON array of hosts, or {hosts: [...]}. */
export function parseAllowList(raw: string | null | undefined): string[] | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    const list = Array.isArray(v) ? v : v && typeof v === "object" && Array.isArray((v as { hosts?: unknown }).hosts) ? (v as { hosts: unknown[] }).hosts : null;
    if (!list) return null;
    const hosts = list.filter((h): h is string => typeof h === "string" && h.trim().length > 0).map((h) => h.trim().toLowerCase());
    return hosts.length ? hosts : null;
  } catch {
    return null;
  }
}

async function readCapped(res: Response, max: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total < max) {
    const { done, value } = await reader.read();
    if (done || !value) break;
    chunks.push(value);
    total += value.byteLength;
  }
  if (total >= max) await reader.cancel().catch(() => undefined);
  const all = new Uint8Array(Math.min(total, max));
  let at = 0;
  for (const c of chunks) {
    const take = Math.min(c.byteLength, all.byteLength - at);
    all.set(c.subarray(0, take), at);
    at += take;
    if (at >= all.byteLength) break;
  }
  return new TextDecoder().decode(all);
}

/** The first `bytes` bytes of a string as UTF-8, cut on a character boundary. */
export function excerpt(text: string, bytes = EXCERPT_BYTES): string {
  const enc = new TextEncoder().encode(text);
  if (enc.byteLength <= bytes) return text;
  return new TextDecoder().decode(enc.subarray(0, bytes)).replace(/�$/, "");
}

function parseRetryAfter(v: string | null, now: number): number | null {
  if (!v) return null;
  if (/^\d+$/.test(v.trim())) return Number(v.trim()) * 1000;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : Math.max(0, t - now);
}

/** One attempt of an http action. Never throws. */
export async function sendHttp(action: HttpAction, o: SendOptions): Promise<AttemptResult> {
  const now = o.now ?? (() => Date.now());
  const started = now();
  const secrets = o.secrets;
  const refused = (error: string): AttemptResult => ({
    outcome: "failed",
    sent: false,
    retryable: false,
    retryAfterMs: null,
    httpStatus: null,
    durationMs: now() - started,
    responseExcerpt: null,
    captured: null,
    error: redactSecrets(error, secrets),
  });

  // Render with the values; a missing secret is a failure, not an empty header.
  for (const v of Object.values(action.headers)) {
    for (const name of secretRefs(v)) if (typeof secrets[name] !== "string") return refused(`the secret ${name} is not set`);
  }
  let req;
  try {
    req = renderHttpRequest(action, { ...o.vars, secret: secrets });
  } catch (e) {
    if (e instanceof TemplateError) return refused(`the request could not be rendered: ${e.message}`);
    return refused("the request could not be rendered");
  }

  // The URL, the allow-list, then every address the host resolves to.
  const checked = checkJobUrl(req.url);
  if (!checked.ok) return refused(`the URL is not allowed: ${checked.reason}`);
  const host = checked.url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!hostAllowed(host, o.allowList)) return refused(`${host} is not on the organization's host allow-list (${JOBS_ALLOWLIST_SETTING})`);
  let addresses: string[];
  try {
    addresses = await (o.resolve ?? ((h: string) => resolveHost(h, o.fetch)))(host);
  } catch (e) {
    return { ...refused(`resolving ${host} failed: ${e instanceof Error ? e.message : "error"}`), retryable: true };
  }
  const resolved = checkResolved(host, addresses);
  if (!resolved.ok) return refused(resolved.reason);

  const headers: Record<string, string> = {
    ...req.headers,
    "user-agent": JOBS_USER_AGENT,
    "x-agentdesk-job": o.ids.jobId,
    "x-agentdesk-fire": o.ids.fireId,
    "idempotency-key": o.ids.fireId,
  };
  if (action.sign) {
    const key = secrets[JOBS_SIGNING_SECRET];
    if (!key) return refused(`signing is on but the job has no ${JOBS_SIGNING_SECRET} secret`);
    const ts = String(Math.floor(started / 1000));
    headers["x-agentdesk-timestamp"] = ts;
    headers["x-agentdesk-signature"] = await signBody(key, ts, req.body ?? "");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), action.timeout_seconds * 1000);
  let res: Response;
  try {
    res = await o.fetch(req.url, {
      method: req.method,
      headers,
      ...(req.body !== null ? { body: req.body } : {}),
      redirect: "manual",
      signal: controller.signal,
    });
  } catch (e) {
    clearTimeout(timer);
    const timedOut = controller.signal.aborted;
    return {
      outcome: timedOut ? "timed_out" : "failed",
      sent: true,
      retryable: true,
      retryAfterMs: null,
      httpStatus: null,
      durationMs: now() - started,
      responseExcerpt: null,
      captured: null,
      error: timedOut ? `no response within ${action.timeout_seconds} s` : redactSecrets(`the request failed: ${e instanceof Error ? e.message : "network error"}`, secrets),
    };
  }

  let text = "";
  let readFailed = false;
  try {
    text = await readCapped(res, RESPONSE_READ_MAX);
  } catch {
    readFailed = true;
  } finally {
    clearTimeout(timer);
  }
  const status = res.status;
  const durationMs = now() - started;
  const ok = isSuccess(status, action.success);
  const redirect = status >= 300 && status < 400;

  let captured: Record<string, unknown> | null = null;
  if (ok && action.capture.length) {
    try {
      const json = JSON.parse(text) as unknown;
      captured = {};
      for (const c of action.capture) {
        const v = readJsonPath(json, c.path);
        if (v !== undefined) captured[c.name] = redactDeep(v, secrets);
      }
    } catch {
      captured = null;
    }
  }

  let error: string | null = null;
  if (readFailed && !controller.signal.aborted) error = "the response body could not be read";
  if (!ok) error = redirect ? `the endpoint answered ${status} (a redirect; redirects are not followed)` : `the endpoint answered ${status}`;
  const timedOut = controller.signal.aborted && readFailed;
  return {
    outcome: timedOut ? "timed_out" : ok ? "succeeded" : "failed",
    sent: true,
    retryable: timedOut || (!ok && isRetryableStatus(status)),
    retryAfterMs: !ok ? parseRetryAfter(res.headers.get("retry-after"), now()) : null,
    httpStatus: status,
    durationMs,
    responseExcerpt: text ? excerpt(redactSecrets(text, secrets)) : null,
    captured,
    error: timedOut ? `the response did not finish within ${action.timeout_seconds} s` : error,
  };
}
