import { avatarPath, checkAvatarUpload, GENERATED_AVATAR_REVISION, isUploadedAvatarUrl, AVATAR_MAX_BYTES } from "@saas/contracts/avatar";
import type { AgentsRepository } from "@saas/db/agents";
import { createAgentsRepository } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import { fail, invalid, notFound, ok, parsePublicId, toPublicId, unavailable } from "@saas/worker-kit";
import { generatedAvatarPng, type Bytes } from "./avatar-png.js";
import type { Env } from "./env.js";
import { publicProfile } from "./mappers.js";

// AD-48: an agent's avatar. Upload (PUT) and reset (DELETE) are authorized
// like the profile update; the image is served at a public, read-only path —
// the upload when there is one, else the generated bot — so Slack can fetch
// it as icon_url.

export const AVATAR_PATH = /^\/v1\/avatars\/(prj_[a-f0-9]{32})\.png$/;
const BOT_AVATAR = /^\/v1\/organizations\/([^/]+)\/projects\/([^/]+)\/bot\/avatar$/;

type Gate = (m: RegExpMatchArray, action: string) => Promise<{ orgId: string; projectId: string; project: { name: string } } | null>;
type Audit = (orgId: string, type: string, projectId: string, payload: Record<string, unknown>) => Promise<unknown>;
type Route = [string, RegExp, (m: RegExpMatchArray) => Promise<Response>];

/** True when `avatarUrl` is the upload of the agent whose internal project id is `projectId`. */
export function isUploadedAvatarFor(avatarUrl: string | null | undefined, projectId: string): boolean {
  return isUploadedAvatarUrl(avatarUrl, toPublicId("prj", projectId));
}

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromBase64(b64: string): Bytes {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

async function sha256Hex(bytes: Bytes): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The uploaded image's version in its URL: the first 12 hex of its sha256. */
export const uploadVersion = (sha256: string) => sha256.slice(0, 12);

export async function servePublicAvatar(request: Request, env: Env, prjPublicId: string, url: URL, requestId: string): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return fail("unsupported", "Method not allowed", 405, requestId);
  const projectId = parsePublicId(prjPublicId, "prj");
  if (!projectId) return notFound(requestId);
  if (!env.PLATFORM_DB) return unavailable(requestId);
  const found = await createAgentsRepository(createSqlExecutor(env.PLATFORM_DB)).avatarForPublic(projectId);
  if (!found) return notFound(requestId);
  const current = found.upload ? uploadVersion(found.upload.sha256) : GENERATED_AVATAR_REVISION;
  const body = found.upload ? fromBase64(found.upload.bytesB64) : await generatedAvatarPng(prjPublicId);
  const headers = new Headers({
    "content-type": found.upload ? found.upload.contentType : "image/png",
    "content-length": String(body.length),
    // The URL Slack and the console use carries ?v= of what is current, so
    // it can be kept long; any other ?v= (or none) is kept briefly.
    "cache-control": url.searchParams.get("v") === current ? "public, max-age=604800, immutable" : "public, max-age=300",
    etag: `"${current}"`,
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'",
    "x-request-id": requestId,
  });
  return new Response(request.method === "HEAD" ? null : body, { status: 200, headers });
}

export function avatarRoutes(env: Env, repo: AgentsRepository, request: Request, requestId: string, gate: Gate, audit: Audit): Route[] {
  return [
    [
      "PUT",
      BOT_AVATAR,
      async (m) => {
        const g = await gate(m, "bot.config.write");
        if (!g) return notFound(requestId);
        if (!env.PUBLIC_API_ORIGIN) return unavailable(requestId);
        const declared = Number(request.headers.get("content-length") ?? "0");
        if (declared > AVATAR_MAX_BYTES) return fail("payload_too_large", "An avatar is at most 256 KB", 413, requestId);
        const bytes = new Uint8Array(await request.arrayBuffer());
        if (bytes.length > AVATAR_MAX_BYTES) return fail("payload_too_large", "An avatar is at most 256 KB", 413, requestId);
        const check = checkAvatarUpload(request.headers.get("content-type"), bytes);
        if (!check.ok) return invalid(requestId, { avatar: [check.reason] });
        const sha256 = await sha256Hex(bytes);
        await repo.putAvatar({ orgId: g.orgId, projectId: g.projectId, contentType: check.contentType, bytesB64: toBase64(bytes), byteLength: bytes.length, sha256 });
        const prj = toPublicId("prj", g.projectId);
        const avatarUrl = `${env.PUBLIC_API_ORIGIN.replace(/\/+$/, "")}${avatarPath(prj)}?v=${uploadVersion(sha256)}`;
        const existing = await repo.getProfile(g.orgId, g.projectId);
        const profile = await repo.setProfileAvatar({ orgId: g.orgId, projectId: g.projectId, displayName: existing?.displayName ?? g.project.name, avatarUrl });
        await audit(g.orgId, "bot.avatar.uploaded", g.projectId, { contentType: check.contentType, bytes: bytes.length });
        return ok(publicProfile(profile), requestId);
      },
    ],
    [
      "DELETE",
      BOT_AVATAR,
      async (m) => {
        const g = await gate(m, "bot.config.write");
        if (!g) return notFound(requestId);
        await repo.deleteAvatar(g.orgId, g.projectId);
        const existing = await repo.getProfile(g.orgId, g.projectId);
        const profile = await repo.setProfileAvatar({ orgId: g.orgId, projectId: g.projectId, displayName: existing?.displayName ?? g.project.name, avatarUrl: null });
        await audit(g.orgId, "bot.avatar.reset", g.projectId, {});
        return ok(publicProfile(profile), requestId);
      },
    ],
  ];
}
