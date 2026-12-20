import crypto from "node:crypto";

if (!globalThis.crypto?.subtle) {
  Object.defineProperty(globalThis, "crypto", { value: crypto.webcrypto });
}
if (typeof globalThis.crypto.randomUUID !== "function") {
  (globalThis.crypto as unknown as { randomUUID: () => string }).randomUUID = () => crypto.randomUUID();
}

import type { CliDeviceGrant, CliDeviceRepository, CreateCliDeviceGrantInput, IdentityResult } from "@saas/db/identity";
import { createFakeRepository } from "./helpers/fake-repository";
import {
  cleanLabel,
  createCliDeviceService,
  formatUserCode,
  generateUserCode,
  normalizeUserCode,
} from "../../../apps/identity-worker/src/services/cli-device";
import { parseSessionToken, userPublicId } from "../../../apps/identity-worker/src/ids";

// CLI-1: the desky CLI's device sign-in, against an in-memory grant store that
// keeps the same guarded-update rules as the D1 repository (tested on real
// SQLite in tests/db).

function fakeGrants(): CliDeviceRepository & { rows: Map<string, CliDeviceGrant & { hash: string }> } {
  const rows = new Map<string, CliDeviceGrant & { hash: string }>();
  const ok = <T>(value: T): IdentityResult<T> => ({ ok: true, value });
  const notFound: IdentityResult<never> = { ok: false, error: { kind: "not_found" } };
  const strip = (r: CliDeviceGrant & { hash: string }): CliDeviceGrant => ({
    id: r.id,
    userCode: r.userCode,
    clientName: r.clientName,
    clientHost: r.clientHost,
    status: r.status,
    userId: r.userId,
    sessionId: r.sessionId,
    createdAt: r.createdAt,
    expiresAt: r.expiresAt,
    decidedAt: r.decidedAt,
    redeemedAt: r.redeemedAt,
  });
  return {
    rows,
    async create(input: CreateCliDeviceGrantInput) {
      for (const r of rows.values()) {
        if (r.hash === input.deviceCodeHash || (r.status === "pending" && r.userCode === input.userCode)) {
          return { ok: false, error: { kind: "conflict", entity: "cli_device_grant" } };
        }
      }
      const row = {
        id: input.id,
        hash: input.deviceCodeHash,
        userCode: input.userCode,
        clientName: input.clientName,
        clientHost: input.clientHost,
        status: "pending" as const,
        userId: null,
        sessionId: null,
        createdAt: input.createdAt,
        expiresAt: input.expiresAt,
        decidedAt: null,
        redeemedAt: null,
      };
      rows.set(row.id, row);
      return ok(strip(row));
    },
    async getByDeviceCodeHash(hash) {
      for (const r of rows.values()) if (r.hash === hash) return ok(strip(r));
      return notFound;
    },
    async getPendingByUserCode(code) {
      for (const r of rows.values()) if (r.userCode === code && r.status === "pending") return ok(strip(r));
      return notFound;
    },
    async decide(id, decision, userId, at) {
      const r = rows.get(id);
      if (!r || r.status !== "pending") return notFound;
      Object.assign(r, { status: decision, userId, decidedAt: at });
      return ok(strip(r));
    },
    async redeem(id, sessionId, at) {
      const r = rows.get(id);
      if (!r || r.status !== "approved") return notFound;
      Object.assign(r, { status: "redeemed", sessionId, redeemedAt: at });
      return ok(strip(r));
    },
    async deleteExpired(before) {
      let n = 0;
      for (const [id, r] of rows) if (r.expiresAt < before && r.status !== "redeemed") (rows.delete(id), n++);
      return ok(n);
    },
  };
}

describe("CLI device sign-in (CLI-1)", () => {
  let clock = new Date("2026-12-20T12:00:00.000Z");
  const now = () => clock;

  async function setup() {
    const repo = createFakeRepository();
    const grants = fakeGrants();
    const service = createCliDeviceService({ repo, grants, now });
    // A person with a console session.
    const user = await repo.createUser({
      id: crypto.randomUUID(),
      email: "rahul@example.com",
      emailLower: "rahul@example.com",
      displayName: "Rahul",
      createdAt: clock,
    } as never);
    if (!user.ok) throw new Error("user");
    return { repo, grants, service, userId: user.value.id };
  }

  beforeEach(() => {
    clock = new Date("2026-12-20T12:00:00.000Z");
  });

  it("starts, waits, is approved, and redeems once for a working session", async () => {
    const { repo, grants, service, userId } = await setup();
    const started = await service.start({ clientName: "desky 0.1.0", clientHost: "laptop" });
    if (!started.ok) throw new Error("start failed");
    expect(started.deviceCode).toMatch(/^[0-9a-f]{64}$/);
    expect(started.userCode).toMatch(/^[B-Z]{4}-[B-Z]{4}$/);
    expect(started.interval).toBe(5);
    // Only the hash is stored.
    const stored = [...grants.rows.values()][0]!;
    expect(stored.hash).not.toBe(started.deviceCode);

    expect((await service.poll(started.deviceCode)).status).toBe("pending");

    const described = await service.describe(started.userCode.toLowerCase());
    expect(described.ok && described.grant.clientHost).toBe("laptop");

    const decided = await service.decide(started.userCode, true, userId);
    expect(decided.ok && decided.grant.status).toBe("approved");

    const done = await service.poll(started.deviceCode);
    if (done.status !== "complete") throw new Error(`expected complete, got ${done.status}`);
    expect(done.user.id).toBe(userPublicId(userId));
    expect(parseSessionToken(done.token)).not.toBeNull();
    expect(repo._sessions.size).toBe(1);
    expect(repo._securityEvents.map((e) => e.eventType)).toEqual(["cli_device.approved", "session.created"]);
    expect(JSON.stringify(repo._securityEvents)).not.toContain(started.deviceCode);

    // Redeemed: the same device code never yields a second session.
    const again = await service.poll(started.deviceCode);
    expect(again.status === "error" && again.error).toBe("invalid_grant");
    expect(repo._sessions.size).toBe(1);
  });

  it("reports denied, and a code cannot be decided twice", async () => {
    const { service, userId } = await setup();
    const started = await service.start({ clientName: null, clientHost: null });
    if (!started.ok) throw new Error("start failed");
    expect((await service.decide(started.userCode, false, userId)).ok).toBe(true);
    expect((await service.poll(started.deviceCode)).status).toBe("denied");
    const second = await service.decide(started.userCode, true, userId);
    expect(!second.ok && second.error).toBe("not_found");
  });

  it("expires after ten minutes, for polls and for the console", async () => {
    const { service, userId } = await setup();
    const started = await service.start({ clientName: null, clientHost: null });
    if (!started.ok) throw new Error("start failed");
    clock = new Date(clock.getTime() + 10 * 60 * 1000 + 1);
    expect((await service.poll(started.deviceCode)).status).toBe("expired");
    const late = await service.decide(started.userCode, true, userId);
    expect(!late.ok && late.error).toBe("not_found");
  });

  it("refuses unknown device codes and malformed user codes", async () => {
    const { service, userId } = await setup();
    const unknown = await service.poll("0".repeat(64));
    expect(unknown.status === "error" && unknown.error).toBe("invalid_grant");
    const bad = await service.decide("AEIO-UAEI", true, userId);
    expect(!bad.ok && bad.error).toBe("validation_failed");
  });

  it("makes readable codes and cleans client labels", () => {
    for (let i = 0; i < 200; i++) {
      const code = generateUserCode();
      expect(code).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{8}$/);
      expect(normalizeUserCode(formatUserCode(code).toLowerCase())).toBe(code);
    }
    expect(normalizeUserCode("BCDF-GHJ")).toBeNull();
    expect(cleanLabel("  laptop\u0007\n ")).toBe("laptop");
    expect(cleanLabel("x".repeat(200))).toHaveLength(80);
    expect(cleanLabel(42)).toBeNull();
  });
});
