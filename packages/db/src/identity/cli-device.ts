import type { SqlExecutor } from "../d1/executor.js";
import { isUniqueViolation } from "../d1/errors.js";
import type { IdentityResult } from "./types.js";

// CLI-1: device grants for the desky CLI's sign-in (migration 480). A grant
// starts `pending`, is `approved` or `denied` once by a signed-in person, and an
// approved grant is `redeemed` exactly once for a new session. Every state
// change is a guarded UPDATE (`WHERE status = …`), so two racing approvals or
// two racing polls cannot both win.

export type CliDeviceGrantStatus = "pending" | "approved" | "denied" | "redeemed";

export interface CliDeviceGrant {
  id: string;
  userCode: string;
  clientName: string | null;
  clientHost: string | null;
  status: CliDeviceGrantStatus;
  userId: string | null;
  sessionId: string | null;
  createdAt: Date;
  expiresAt: Date;
  decidedAt: Date | null;
  redeemedAt: Date | null;
}

export interface CreateCliDeviceGrantInput {
  id: string;
  deviceCodeHash: string;
  userCode: string;
  clientName: string | null;
  clientHost: string | null;
  createdAt: Date;
  expiresAt: Date;
}

export interface CliDeviceRepository {
  create(input: CreateCliDeviceGrantInput): Promise<IdentityResult<CliDeviceGrant>>;
  getByDeviceCodeHash(deviceCodeHash: string): Promise<IdentityResult<CliDeviceGrant>>;
  getPendingByUserCode(userCode: string): Promise<IdentityResult<CliDeviceGrant>>;
  decide(id: string, decision: "approved" | "denied", userId: string, at: Date): Promise<IdentityResult<CliDeviceGrant>>;
  redeem(id: string, sessionId: string, at: Date): Promise<IdentityResult<CliDeviceGrant>>;
  /** Housekeeping: drop grants that expired before `before` and were never redeemed. */
  deleteExpired(before: Date): Promise<IdentityResult<number>>;
}

function mapGrant(row: Record<string, unknown>): CliDeviceGrant {
  const date = (v: unknown) => (v ? new Date(v as string) : null);
  return {
    id: row.id as string,
    userCode: row.user_code as string,
    clientName: (row.client_name as string | null) ?? null,
    clientHost: (row.client_host as string | null) ?? null,
    status: row.status as CliDeviceGrantStatus,
    userId: (row.user_id as string | null) ?? null,
    sessionId: (row.session_id as string | null) ?? null,
    createdAt: new Date(row.created_at as string),
    expiresAt: new Date(row.expires_at as string),
    decidedAt: date(row.decided_at),
    redeemedAt: date(row.redeemed_at),
  };
}

const COLUMNS =
  "id, user_code, client_name, client_host, status, user_id, session_id, created_at, expires_at, decided_at, redeemed_at";

function internal(message: string): IdentityResult<never> {
  return { ok: false, error: { kind: "internal", message } };
}

export function createCliDeviceRepository(executor: SqlExecutor): CliDeviceRepository {
  const one = async (sql: string, params: unknown[], what: string): Promise<IdentityResult<CliDeviceGrant>> => {
    try {
      const result = await executor.execute<Record<string, unknown>>(sql, params);
      if (result.rowCount === 0) return { ok: false, error: { kind: "not_found" } };
      return { ok: true, value: mapGrant(result.rows[0]!) };
    } catch {
      return internal(`Failed to ${what}`);
    }
  };

  return {
    async create(input) {
      try {
        const result = await executor.execute<Record<string, unknown>>(
          `INSERT INTO identity_cli_device_grants
             (id, device_code_hash, user_code, client_name, client_host, status, created_at, expires_at)
           VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7)
           RETURNING ${COLUMNS}`,
          [
            input.id,
            input.deviceCodeHash,
            input.userCode,
            input.clientName,
            input.clientHost,
            input.createdAt.toISOString(),
            input.expiresAt.toISOString(),
          ],
        );
        if (result.rowCount === 0) return { ok: false, error: { kind: "conflict", entity: "cli_device_grant" } };
        return { ok: true, value: mapGrant(result.rows[0]!) };
      } catch (err: unknown) {
        if (isUniqueViolation(err)) return { ok: false, error: { kind: "conflict", entity: "cli_device_grant" } };
        return internal("Failed to create CLI device grant");
      }
    },

    getByDeviceCodeHash(deviceCodeHash) {
      return one(
        `SELECT ${COLUMNS} FROM identity_cli_device_grants WHERE device_code_hash = $1`,
        [deviceCodeHash],
        "read CLI device grant",
      );
    },

    getPendingByUserCode(userCode) {
      return one(
        `SELECT ${COLUMNS} FROM identity_cli_device_grants WHERE user_code = $1 AND status = 'pending'`,
        [userCode],
        "read CLI device grant",
      );
    },

    decide(id, decision, userId, at) {
      return one(
        `UPDATE identity_cli_device_grants
         SET status = $2, user_id = $3, decided_at = $4
         WHERE id = $1 AND status = 'pending'
         RETURNING ${COLUMNS}`,
        [id, decision, userId, at.toISOString()],
        "decide CLI device grant",
      );
    },

    redeem(id, sessionId, at) {
      return one(
        `UPDATE identity_cli_device_grants
         SET status = 'redeemed', session_id = $2, redeemed_at = $3
         WHERE id = $1 AND status = 'approved'
         RETURNING ${COLUMNS}`,
        [id, sessionId, at.toISOString()],
        "redeem CLI device grant",
      );
    },

    async deleteExpired(before) {
      try {
        const result = await executor.execute(
          `DELETE FROM identity_cli_device_grants WHERE expires_at < $1 AND status <> 'redeemed' RETURNING id`,
          [before.toISOString()],
        );
        return { ok: true, value: result.rowCount };
      } catch {
        return internal("Failed to delete expired CLI device grants");
      }
    },
  };
}
