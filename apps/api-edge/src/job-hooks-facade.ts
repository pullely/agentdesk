import type { Env } from "./env";
import { errorResponse } from "./http";

/**
 * Public, unauthenticated inbound webhook for an agent job's `webhook`
 * trigger (agentdesk-agent-jobs JB-10, design §2.3):
 *
 *   POST /v1/hooks/jobs/<job_…>/<jt_…>
 *
 * The URL is not the credential. api-edge does not verify or parse: it
 * passes the RAW body and the signature headers to jobs-worker, which holds
 * the trigger's secret (in the vault), checks the timestamp window and the
 * HMAC, and refuses a replay. The secret never lives at the edge.
 */

const JOB_HOOK_RE = /^\/v1\/hooks\/jobs\/(job_[A-Za-z0-9]{1,64})\/(jt_[A-Za-z0-9]{6,32})$/;
const FORWARDED = ["content-type", "x-agentdesk-timestamp", "x-agentdesk-signature"];
/** design §2.3: the body is at most 32 KB; a little room for the check downstream to answer 413. */
const MAX_BODY = 64 * 1024;

export function isJobHookRoute(pathname: string): boolean {
  return pathname.startsWith("/v1/hooks/jobs/");
}

export async function handleJobHookRoute(request: Request, env: Env, requestId: string, pathname: string): Promise<Response> {
  const m = JOB_HOOK_RE.exec(pathname);
  if (!m) return errorResponse("not_found", "No such webhook", 404, requestId);
  if (request.method !== "POST") return errorResponse("method_not_allowed", "Method not allowed", 405, requestId);
  if (!env.JOBS_WORKER) return errorResponse("service_unavailable", "Jobs service unavailable", 503, requestId);
  const length = Number(request.headers.get("content-length") ?? "0");
  if (length > MAX_BODY) return errorResponse("payload_too_large", "The body is at most 32 KB", 413, requestId);

  const headers = new Headers();
  headers.set("x-request-id", requestId);
  headers.set("x-internal-caller", "api-edge");
  for (const name of FORWARDED) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  // The raw bytes, unread, so the body the sender signed reaches the verifier intact.
  return env.JOBS_WORKER.fetch(`https://jobs.internal/internal/jobs/hook/${m[1]}/${m[2]}`, { method: "POST", headers, body: request.body });
}
