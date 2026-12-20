import type { Env } from "../env.js";
import { createSqlExecutor } from "@saas/db/d1";
import { createCliDeviceRepository, createIdentityRepository } from "@saas/db/identity";
import { createAuthService } from "../services/auth.js";
import { cleanLabel, createCliDeviceService } from "../services/cli-device.js";
import { errorResponse, extractBearerToken, successResponse, validationError } from "../http.js";
import { extractRequestContext } from "../request-context.js";
import { parseUserPublicId } from "../ids.js";

// CLI-1: the desky CLI's device sign-in.
//   POST /v1/auth/cli/device/start                 (no session) → codes
//   POST /v1/auth/cli/device/poll                  (no session) → pending | denied | expired | complete
//   GET  /v1/auth/cli/device/{userCode}            (console session) → what is asking
//   POST /v1/auth/cli/device/{userCode}/approve    (console session)
//   POST /v1/auth/cli/device/{userCode}/deny       (console session)

export const CLI_DEVICE_CODE_RE = /^\/v1\/auth\/cli\/device\/([A-Za-z]{4}-?[A-Za-z]{4})(?:\/(approve|deny))?$/;

const DEVICE_CODE_RE = /^[0-9a-f]{64}$/;

async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  const text = await request.text();
  if (!text.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The console origin the person approves on (first allow-listed origin). */
function consoleOrigin(env: Env): string | null {
  const first = (env.OAUTH_ALLOWED_CONSOLE_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .find((s) => /^https?:\/\//.test(s));
  return first ? first.replace(/\/+$/, "") : null;
}

function withDb(env: Env, requestId: string, fn: (db: ReturnType<typeof createSqlExecutor>) => Promise<Response>): Promise<Response> {
  if (!env.PLATFORM_DB) {
    return Promise.resolve(errorResponse("internal_error", "Database not configured", 503, requestId));
  }
  const executor = createSqlExecutor(env.PLATFORM_DB);
  return fn(executor)
    .catch(() => errorResponse("internal_error", "An unexpected error occurred", 500, requestId))
    .finally(() => executor.dispose()) as Promise<Response>;
}

export function handleCliDeviceStart(request: Request, env: Env, requestId: string): Promise<Response> {
  return withDb(env, requestId, async (executor) => {
    const body = await readJson(request);
    if (body === null) return errorResponse("bad_request", "Invalid JSON body", 400, requestId);
    const service = createCliDeviceService({
      repo: createIdentityRepository(executor),
      grants: createCliDeviceRepository(executor),
      now: () => new Date(),
      ctx: extractRequestContext(request, requestId),
    });
    const result = await service.start({ clientName: cleanLabel(body.clientName), clientHost: cleanLabel(body.host) });
    if (!result.ok) return errorResponse(result.error, result.message, 500, requestId);
    const origin = consoleOrigin(env);
    const verificationUri = origin ? `${origin}/cli` : null;
    return successResponse(
      {
        deviceCode: result.deviceCode,
        userCode: result.userCode,
        verificationUri,
        verificationUriComplete: verificationUri ? `${verificationUri}?code=${encodeURIComponent(result.userCode)}` : null,
        expiresAt: result.expiresAt.toISOString(),
        expiresIn: Math.round((result.expiresAt.getTime() - Date.now()) / 1000),
        interval: result.interval,
      },
      requestId,
      200,
    );
  });
}

export function handleCliDevicePoll(request: Request, env: Env, requestId: string): Promise<Response> {
  return withDb(env, requestId, async (executor) => {
    const body = await readJson(request);
    if (body === null) return errorResponse("bad_request", "Invalid JSON body", 400, requestId);
    const deviceCode = body.deviceCode;
    if (typeof deviceCode !== "string" || !DEVICE_CODE_RE.test(deviceCode)) {
      return validationError(requestId, { deviceCode: ["deviceCode is required"] });
    }
    const service = createCliDeviceService({
      repo: createIdentityRepository(executor),
      grants: createCliDeviceRepository(executor),
      now: () => new Date(),
      ctx: extractRequestContext(request, requestId),
    });
    const result = await service.poll(deviceCode);
    if (result.status === "error") {
      return errorResponse(result.error, result.message, result.error === "invalid_grant" ? 400 : 500, requestId);
    }
    if (result.status === "complete") {
      return successResponse(
        {
          status: "complete",
          token: result.token,
          tokenType: "bearer" as const,
          expiresAt: result.expiresAt.toISOString(),
          user: result.user,
        },
        requestId,
        200,
      );
    }
    return successResponse({ status: result.status, interval: result.interval }, requestId, 200);
  });
}

export function handleCliDeviceCode(request: Request, env: Env, requestId: string, pathname: string): Promise<Response> {
  const match = CLI_DEVICE_CODE_RE.exec(pathname);
  const userCode = match?.[1] ?? "";
  const action = match?.[2] ?? null;
  if (action === null && request.method !== "GET") {
    return Promise.resolve(errorResponse("unsupported", "Method not allowed", 405, requestId));
  }
  if (action !== null && request.method !== "POST") {
    return Promise.resolve(errorResponse("unsupported", "Method not allowed", 405, requestId));
  }
  const token = extractBearerToken(request);
  if (!token) {
    return Promise.resolve(errorResponse("unauthenticated", "Missing or invalid Authorization header", 401, requestId));
  }
  return withDb(env, requestId, async (executor) => {
    const repo = createIdentityRepository(executor);
    // Only a person's console session may approve a CLI sign-in: an API key or
    // another CLI token does not parse as a session and is refused here.
    const session = await createAuthService({ repo, now: () => new Date() }).getSession(token);
    if ("error" in session) return errorResponse("unauthenticated", session.message, 401, requestId);
    const userId = parseUserPublicId(session.user.id);
    if (!userId) return errorResponse("unauthenticated", "Invalid session", 401, requestId);

    const service = createCliDeviceService({
      repo,
      grants: createCliDeviceRepository(executor),
      now: () => new Date(),
      ctx: extractRequestContext(request, requestId),
    });
    const result = action === null ? await service.describe(userCode) : await service.decide(userCode, action === "approve", userId);
    if (!result.ok) {
      const status = result.error === "not_found" ? 404 : result.error === "validation_failed" ? 422 : 500;
      return errorResponse(result.error, result.message, status, requestId);
    }
    return successResponse({ request: result.grant }, requestId, 200);
  });
}
