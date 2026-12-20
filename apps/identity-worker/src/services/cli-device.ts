import type { IdentityRepository, CliDeviceGrant, CliDeviceRepository } from "@saas/db/identity";
import { hashSha256 } from "../crypto.js";
import {
  buildSessionToken,
  generateSecurityEventId,
  generateSessionId,
  generateTokenSecret,
  userPublicId,
} from "../ids.js";
import type { RequestContext } from "./auth.js";

// CLI-1: the desky CLI's sign-in, a device grant (RFC 8628) as the orun CLI
// uses against Orunbase. `desky login` calls start, shows the user code and
// opens the console's /cli page; the person, signed in to the console,
// approves the code; the CLI's poll redeems the approved grant exactly once
// for a new session of that person (the same opaque session token the console
// gets). Only the device code's sha256 is stored, and the token is minted at
// redemption, never stored.

export const CLI_DEVICE_TTL_MS = 10 * 60 * 1000;
export const CLI_DEVICE_POLL_INTERVAL_S = 5;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Expired grants are kept this long so a late poll still reads "expired". */
const EXPIRED_GRACE_MS = 60 * 60 * 1000;

// No vowels (no words), no look-alikes: 20 letters, 8 of them ≈ 2.6e10 codes.
const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";
const USER_CODE_LENGTH = 8;

export function generateUserCode(): string {
  let out = "";
  const buf = new Uint8Array(1);
  while (out.length < USER_CODE_LENGTH) {
    crypto.getRandomValues(buf);
    const v = buf[0]!;
    // Rejection sampling keeps every letter equally likely (240 = 12 × 20).
    if (v >= 240) continue;
    out += USER_CODE_ALPHABET[v % USER_CODE_ALPHABET.length];
  }
  return out;
}

/** "bcdf-ghjk", "BCDFGHJK" → "BCDFGHJK"; anything else → null. */
export function normalizeUserCode(input: string): string | null {
  const code = input.toUpperCase().replace(/[\s-]/g, "");
  if (code.length !== USER_CODE_LENGTH) return null;
  for (const ch of code) if (!USER_CODE_ALPHABET.includes(ch)) return null;
  return code;
}

export function formatUserCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Trim to a printable, bounded label; the CLI reports these about itself. */
export function cleanLabel(value: unknown, max = 80): string | null {
  if (typeof value !== "string") return null;
  let cleaned = "";
  for (const ch of value) {
    const c = ch.codePointAt(0)!;
    if (c >= 0x20 && c !== 0x7f) cleaned += ch;
  }
  cleaned = cleaned.trim();
  if (!cleaned) return null;
  return cleaned.slice(0, max);
}

export interface CliDeviceView {
  userCode: string;
  clientName: string | null;
  clientHost: string | null;
  status: CliDeviceGrant["status"];
  createdAt: string;
  expiresAt: string;
}

function view(grant: CliDeviceGrant): CliDeviceView {
  return {
    userCode: formatUserCode(grant.userCode),
    clientName: grant.clientName,
    clientHost: grant.clientHost,
    status: grant.status,
    createdAt: grant.createdAt.toISOString(),
    expiresAt: grant.expiresAt.toISOString(),
  };
}

export type StartResult =
  | { ok: true; deviceCode: string; userCode: string; expiresAt: Date; interval: number }
  | { ok: false; error: "internal_error"; message: string };

export type PollResult =
  | { status: "pending" | "denied" | "expired"; interval: number }
  | {
      status: "complete";
      token: string;
      expiresAt: Date;
      user: { id: string; email: string; displayName: string | null };
    }
  | { status: "error"; error: "invalid_grant" | "internal_error"; message: string };

export type DescribeResult =
  | { ok: true; grant: CliDeviceView }
  | { ok: false; error: "not_found" | "validation_failed" | "internal_error"; message: string };

export interface CliDeviceServiceDeps {
  repo: IdentityRepository;
  grants: CliDeviceRepository;
  now: () => Date;
  ctx?: RequestContext;
}

export function createCliDeviceService(deps: CliDeviceServiceDeps) {
  const { repo, grants, now, ctx } = deps;

  const eventBase = () => ({
    id: generateSecurityEventId(),
    requestId: ctx?.requestId ?? null,
    ip: ctx?.ip ?? null,
    userAgent: ctx?.userAgent ?? null,
    occurredAt: now(),
  });

  async function pendingByCode(rawCode: string): Promise<DescribeResult & { raw?: CliDeviceGrant }> {
    const code = normalizeUserCode(rawCode);
    if (!code) return { ok: false, error: "validation_failed", message: "That is not a valid code" };
    const found = await grants.getPendingByUserCode(code);
    if (!found.ok) {
      if (found.error.kind === "not_found") {
        return { ok: false, error: "not_found", message: "No sign-in is waiting for that code" };
      }
      return { ok: false, error: "internal_error", message: "Failed to read the sign-in request" };
    }
    if (found.value.expiresAt.getTime() <= now().getTime()) {
      return { ok: false, error: "not_found", message: "That code has expired. Run `desky login` again." };
    }
    return { ok: true, grant: view(found.value), raw: found.value };
  }

  return {
    async start(input: { clientName: string | null; clientHost: string | null }): Promise<StartResult> {
      const at = now();
      // Best-effort housekeeping; a failure here must not block a sign-in.
      await grants.deleteExpired(new Date(at.getTime() - EXPIRED_GRACE_MS));
      const expiresAt = new Date(at.getTime() + CLI_DEVICE_TTL_MS);
      for (let attempt = 0; attempt < 3; attempt++) {
        const deviceCode = randomHex(32);
        const userCode = generateUserCode();
        const created = await grants.create({
          id: crypto.randomUUID(),
          deviceCodeHash: await hashSha256(deviceCode),
          userCode,
          clientName: input.clientName,
          clientHost: input.clientHost,
          createdAt: at,
          expiresAt,
        });
        if (created.ok) {
          return { ok: true, deviceCode, userCode: formatUserCode(userCode), expiresAt, interval: CLI_DEVICE_POLL_INTERVAL_S };
        }
        if (created.error.kind !== "conflict") break;
      }
      return { ok: false, error: "internal_error", message: "Failed to start the sign-in" };
    },

    async poll(deviceCode: string): Promise<PollResult> {
      const found = await grants.getByDeviceCodeHash(await hashSha256(deviceCode));
      if (!found.ok) {
        if (found.error.kind === "not_found") {
          return { status: "error", error: "invalid_grant", message: "Unknown or expired sign-in. Run `desky login` again." };
        }
        return { status: "error", error: "internal_error", message: "Failed to read the sign-in request" };
      }
      const grant = found.value;
      const interval = CLI_DEVICE_POLL_INTERVAL_S;
      if (grant.status === "redeemed") {
        return { status: "error", error: "invalid_grant", message: "This sign-in was already used. Run `desky login` again." };
      }
      if (grant.status === "denied") return { status: "denied", interval };
      if (grant.expiresAt.getTime() <= now().getTime()) return { status: "expired", interval };
      if (grant.status === "pending") return { status: "pending", interval };

      // Approved: redeem it once, then mint the session for the approver.
      const userId = grant.userId;
      if (!userId) return { status: "error", error: "internal_error", message: "Sign-in has no approver" };
      const sessionUuid = generateSessionId();
      const redeemed = await grants.redeem(grant.id, sessionUuid, now());
      if (!redeemed.ok) {
        return { status: "error", error: "invalid_grant", message: "This sign-in was already used. Run `desky login` again." };
      }
      const user = await repo.getUserById(userId);
      if (!user.ok) return { status: "error", error: "internal_error", message: "Failed to resolve user" };

      const secret = generateTokenSecret();
      const currentTime = now();
      const expiresAt = new Date(currentTime.getTime() + SESSION_TTL_MS);
      const session = await repo.createSession({
        id: sessionUuid,
        userId,
        tokenHash: await hashSha256(secret),
        expiresAt,
        createdAt: currentTime,
      });
      if (!session.ok) return { status: "error", error: "internal_error", message: "Failed to create session" };

      await repo.recordSecurityEvent({
        ...eventBase(),
        eventType: "session.created",
        outcome: "success",
        userId,
        sessionId: sessionUuid,
        metadata: { method: "cli_device", client: grant.clientName, host: grant.clientHost },
      });

      return {
        status: "complete",
        token: buildSessionToken(sessionUuid, secret),
        expiresAt,
        user: { id: userPublicId(user.value.id), email: user.value.email, displayName: user.value.displayName },
      };
    },

    async describe(userCode: string): Promise<DescribeResult> {
      const r = await pendingByCode(userCode);
      if (!r.ok) return r;
      return { ok: true, grant: r.grant };
    },

    /** `userId` is the approver's user UUID, resolved from their console session. */
    async decide(userCode: string, approve: boolean, userId: string): Promise<DescribeResult> {
      const r = await pendingByCode(userCode);
      if (!r.ok || !r.raw) return r.ok ? { ok: false, error: "internal_error", message: "Failed to read the sign-in request" } : r;
      const decided = await grants.decide(r.raw.id, approve ? "approved" : "denied", userId, now());
      if (!decided.ok) {
        if (decided.error.kind === "not_found") {
          return { ok: false, error: "not_found", message: "That sign-in was already decided" };
        }
        return { ok: false, error: "internal_error", message: "Failed to record the decision" };
      }
      await repo.recordSecurityEvent({
        ...eventBase(),
        eventType: approve ? "cli_device.approved" : "cli_device.denied",
        outcome: "success",
        userId,
        metadata: { client: decided.value.clientName, host: decided.value.clientHost },
      });
      return { ok: true, grant: view(decided.value) };
    },
  };
}
