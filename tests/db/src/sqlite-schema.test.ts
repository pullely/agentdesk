import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSqlExecutor, type D1Binding } from "@saas/db/d1";
import { createCliDeviceRepository, createIdentityRepository } from "@saas/db/identity";
import { createMembershipRepository } from "@saas/db/membership";
import { createProjectsRepository } from "@saas/db/projects";
import { createMeteringRepository } from "@saas/db/metering";
import { createWebhookRepository } from "@saas/db/webhooks";
import { createEventsRepository } from "@saas/db/events";
import { asUuid } from "@saas/db";
import { checkStoreAccess, createDatastoreRepository, storeAccessAllows, prepareStoreCall, StoreRefusal, sharedStores, clearStoreCallCaches } from "@saas/db/agents";
import { D1ApiAdapter } from "@saas/db/runner";

// The runner's own statement splitter — the same one that will feed D1 over
// the REST API — so this suite exercises the production path, not a copy.
const splitStatements = D1ApiAdapter.splitStatements;

// The migrations and the repositories are checked against a REAL SQLite engine
// here, not a mock. Every other repository suite in this package stubs the
// executor and asserts the SQL text — necessary, but blind to whether SQLite
// would accept that text. This suite closes that gap: D1 is SQLite, so a
// statement `node:sqlite` parses and runs is a statement D1 runs.

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_ROOT = resolve(__dirname, "../../..", "packages/db/src/migrations");

function migrationDirs(): string[] {
  return readdirSync(MIGRATIONS_ROOT)
    .filter((d) => existsSync(join(MIGRATIONS_ROOT, d, "up.sql")))
    .sort();
}

/** A D1 binding backed by an in-memory SQLite database. */
function d1Over(db: DatabaseSync): D1Binding {
  return {
    prepare(query: string) {
      let bound: unknown[] = [];
      const statement = {
        bind(...values: unknown[]) {
          bound = values;
          return statement;
        },
        all<T>() {
          const prepared = db.prepare(query);
          const rows = prepared.all(...(bound as never[])) as T[];
          return Promise.resolve({ results: rows, success: true });
        },
      };
      return statement;
    },
    // D1's batch is one implicit transaction: every statement applies or none
    // does. Mirrored with a real SQLite transaction, so the suite proves the
    // rollback rather than assuming it.
    async batch(statements: Array<{ all(): Promise<unknown> }>) {
      db.exec("BEGIN");
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.all());
        db.exec("COMMIT");
        return results;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  } as unknown as D1Binding;
}

function migratedDatabase(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const dir of migrationDirs()) {
    const sql = readFileSync(join(MIGRATIONS_ROOT, dir, "up.sql"), "utf8");
    for (const statement of splitStatements(sql)) db.exec(statement);
  }
  return db;
}

describe("migrations against a real SQLite engine", () => {
  it("apply cleanly in manifest order", () => {
    expect(() => migratedDatabase()).not.toThrow();
  });

  it("are idempotent — a second application changes nothing", () => {
    const db = migratedDatabase();
    for (const dir of migrationDirs()) {
      const sql = readFileSync(join(MIGRATIONS_ROOT, dir, "up.sql"), "utf8");
      for (const statement of splitStatements(sql)) {
        try {
          db.exec(statement);
        } catch (err) {
          // SQLite has no `ADD COLUMN IF NOT EXISTS`; the runner's applied
          // ledger is what stops a column add from running twice. Every other
          // statement must be re-runnable on its own.
          expect(String(err)).toMatch(/duplicate column name/i);
        }
      }
    }
    db.close();
  });

  it("create every table the repositories address, with no schema prefixes left", () => {
    const db = migratedDatabase();
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
        name: string;
      }[]
    ).map((r) => r.name);

    expect(tables).toContain("identity_users");
    expect(tables).toContain("membership_organizations");
    expect(tables).toContain("_migrations_applied");
    // A dot in a table name would mean a Postgres schema survived the port.
    for (const name of tables) expect(name).not.toContain(".");
    db.close();
  });

  it("default timestamps to a parseable ISO-8601 instant", () => {
    // Postgres `now()` became a strftime format string; if that format were
    // wrong, `new Date(row.created_at)` in every row mapper would yield
    // Invalid Date — silently, and only at runtime.
    const db = migratedDatabase();
    db.exec(
      `INSERT INTO identity_users (id, email, email_lower) VALUES ('u1', 'a@b.c', 'a@b.c')`,
    );
    const row = db.prepare("SELECT created_at FROM identity_users").get() as {
      created_at: string;
    };
    expect(row.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Number.isNaN(new Date(row.created_at).getTime())).toBe(false);
    db.close();
  });
});

describe("repositories against a real SQLite engine", () => {
  let db: DatabaseSync;
  let executor: ReturnType<typeof createSqlExecutor>;

  beforeEach(() => {
    db = migratedDatabase();
    executor = createSqlExecutor(d1Over(db));
  });

  afterEach(() => {
    db.close();
  });

  it("round-trips a user through create and read", async () => {
    const repo = createIdentityRepository(executor);
    const created = await repo.createUser({
      id: "11111111-1111-4111-8111-111111111111",
      email: "Ada@Example.com",
      emailLower: "ada@example.com",
      displayName: "Ada",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    });

    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.value.email).toBe("Ada@Example.com");
    expect(created.value.createdAt.toISOString()).toBe("2026-01-01T00:00:00.000Z");

    const found = await repo.getUserByEmail("ada@example.com");
    expect(found.ok).toBe(true);
    if (found.ok) expect(found.value.id).toBe("11111111-1111-4111-8111-111111111111");
  });

  it("maps a real unique-constraint failure to a conflict result", async () => {
    // The dialect's own error, raised by the engine — not a hand-written
    // fixture. This is what makes isUniqueViolation's pattern trustworthy.
    const repo = createIdentityRepository(executor);
    const input = {
      id: "22222222-2222-4222-8222-222222222222",
      email: "dup@example.com",
      emailLower: "dup@example.com",
      displayName: null,
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    };
    expect((await repo.createUser(input)).ok).toBe(true);

    const again = await repo.createUser({
      ...input,
      id: "33333333-3333-4333-8333-333333333333",
    });
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.error.kind).toBe("conflict");
  });

  it("round-trips an organization and its slug lookup", async () => {
    const repo = createMembershipRepository(executor);
    const created = await repo.createOrganization({
      id: "44444444-4444-4444-8444-444444444444",
      name: "Acme",
      slug: "acme",
      slugLower: "acme",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    });
    expect(created.ok).toBe(true);

    const bySlug = await repo.getOrganizationBySlug("acme");
    expect(bySlug.ok).toBe(true);
    if (bySlug.ok) expect(bySlug.value.name).toBe("Acme");
  });

  it("counts through the un-cast COUNT(*) the port left behind", async () => {
    // `COUNT(*)::bigint` was a Postgres cast; SQLite rejects it. This asserts
    // the replacement still returns a usable number through the mapper — the
    // value quota enforcement reads before allowing another project.
    const orgId = asUuid("55555555-5555-4555-8555-555555555555");
    const projects = createProjectsRepository(executor);

    const empty = await projects.countActiveProjects(orgId);
    expect(empty.ok).toBe(true);
    if (empty.ok) expect(empty.value).toBe(0);

    const created = await projects.createProject({
      id: asUuid("66666666-6666-4666-8666-666666666666"),
      orgId,
      name: "First",
      slug: "first",
      slugLower: "first",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    });
    expect(created.ok).toBe(true);

    const counted = await projects.countActiveProjects(orgId);
    expect(counted.ok).toBe(true);
    if (counted.ok) expect(counted.value).toBe(1);
  });
});

// The three queries the port rewrote most, run for real. Each replaced a
// Postgres construct SQLite does not have (date_trunc, md5, INTERVAL, a
// timestamptz cast), and each is a place where a mock executor would happily
// assert the text of SQL that the engine rejects.
describe("the rewritten queries, against a real SQLite engine", () => {
  let db: DatabaseSync;
  let executor: ReturnType<typeof createSqlExecutor>;

  beforeEach(() => {
    db = migratedDatabase();
    executor = createSqlExecutor(d1Over(db));
  });

  afterEach(() => {
    db.close();
  });

  it("materializes usage rollups: strftime buckets, a key-derived id, and an upsert", async () => {
    const repo = createMeteringRepository(executor);
    const orgId = "org-roll";

    // Two records in the same hour, one in the next: the aggregation must fold
    // the first two together and keep the third separate.
    const at = async (iso: string, key: string, quantity: number) => {
      const r = await repo.recordUsage({
        id: `usage-${key}`,
        orgId,
        metric: "api_requests",
        quantity,
        idempotencyKey: key,
        recordedAt: new Date(iso),
      });
      expect(r.ok).toBe(true);
    };
    await at("2026-03-15T11:10:00.000Z", "a", 3);
    await at("2026-03-15T11:50:00.000Z", "b", 4);
    await at("2026-03-15T12:05:00.000Z", "c", 5);

    const first = await repo.materializeUsageRollups({
      bucketType: "hour",
      start: new Date("2026-03-15T11:00:00.000Z"),
      end: new Date("2026-03-15T13:00:00.000Z"),
    });
    expect(first.ok).toBe(true);

    const rows = db
      .prepare(
        "SELECT bucket_start, quantity, record_count FROM metering_usage_rollups ORDER BY bucket_start",
      )
      .all() as { bucket_start: string; quantity: number; record_count: number }[];
    expect(rows).toEqual([
      { bucket_start: "2026-03-15T11:00:00.000Z", quantity: 7, record_count: 2 },
      { bucket_start: "2026-03-15T12:00:00.000Z", quantity: 5, record_count: 1 },
    ]);

    // Re-materializing the same window must UPDATE, never duplicate — the
    // ON CONFLICT target has to match the unique index expression for expression.
    const again = await repo.materializeUsageRollups({
      bucketType: "hour",
      start: new Date("2026-03-15T11:00:00.000Z"),
      end: new Date("2026-03-15T13:00:00.000Z"),
    });
    expect(again.ok).toBe(true);
    const count = db.prepare("SELECT COUNT(*) AS n FROM metering_usage_rollups").get() as {
      n: number;
    };
    expect(count.n).toBe(2);
  });

  it("rotates a webhook secret with a grace window computed by strftime", async () => {
    const repo = createWebhookRepository(executor);
    const orgId = asUuid("77777777-7777-4777-8777-777777777777");
    const endpointId = "wep_rotate";

    const created = await repo.createEndpoint({
      id: endpointId,
      orgId,
      url: "https://example.test/hook",
      secretCiphertext: "envelope-v1",
    });
    expect(created.ok).toBe(true);

    const rotated = await repo.rotateEndpointSecret(orgId, endpointId, {
      secretCiphertext: "envelope-v2",
      gracePeriodSeconds: 3600,
    });
    expect(rotated.ok).toBe(true);

    const row = db
      .prepare(
        `SELECT previous_secret_ciphertext, previous_secret_version, previous_secret_expires_at
         FROM webhooks_webhook_endpoints WHERE id = ?`,
      )
      .get(endpointId) as {
      previous_secret_ciphertext: string;
      previous_secret_version: number;
      previous_secret_expires_at: string;
    };
    expect(row.previous_secret_ciphertext).toBe("envelope-v1");
    expect(row.previous_secret_version).toBe(1);
    // The INTERVAL literal became a strftime modifier; if the modifier were
    // malformed SQLite returns NULL rather than failing, so assert the shape.
    expect(row.previous_secret_expires_at).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
    );
    expect(new Date(row.previous_secret_expires_at).getTime()).toBeGreaterThan(Date.now());
  });

  it("counts a delivery failure streak past the epoch fallback", async () => {
    // The fallback used a `'1970-01-01'::timestamptz` cast; with no prior
    // success the whole count depends on it comparing sanely against the
    // ISO-8601 text the rest of the schema stores.
    const repo = createWebhookRepository(executor);
    const orgId = asUuid("88888888-8888-4888-8888-888888888888");
    const streak = await repo.countConsecutiveEndpointFailures(orgId, "wep_none");
    expect(streak.ok).toBe(true);
    if (streak.ok) expect(streak.value).toBe(0);
  });
});

// The three writes a first sign-in and a first invite make. Each was ported
// from Postgres as one statement built on data-modifying CTEs (`WITH x AS
// (INSERT … RETURNING *)`) and `row_to_json`, neither of which SQLite has, so
// on D1 every one of them failed: onboarding answered "Failed to create
// organization" for every product built from this baseline. The stubbed-
// executor suites asserted the SQL text and could not see it.
describe("the writes onboarding makes, against a real SQLite engine", () => {
  let db: DatabaseSync;
  let executor: ReturnType<typeof createSqlExecutor>;
  const at = new Date("2026-01-01T00:00:00.000Z");
  const orgId = asUuid("55555555-5555-4555-8555-555555555555");

  beforeEach(() => {
    db = migratedDatabase();
    executor = createSqlExecutor(d1Over(db));
  });

  afterEach(() => {
    db.close();
  });

  function bootstrapInput(id: string, slug: string, memberId: string, roleId: string) {
    const org = asUuid(id);
    return {
      org: { id: org, name: slug, slug, slugLower: slug, createdAt: at },
      member: { id: memberId, orgId: org, subjectId: "usr_owner", subjectType: "user", createdAt: at },
      roleAssignment: {
        id: roleId, orgId: org, subjectId: "usr_owner", subjectType: "user",
        role: "owner", scopeKind: "organization", scopeRef: null, createdAt: at,
      },
    };
  }

  function count(table: string): number {
    return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  }

  it("bootstraps an organization with its owner member and role", async () => {
    const repo = createMembershipRepository(executor);
    const result = await repo.bootstrapOrganization(
      bootstrapInput(orgId, "acme", "66666666-6666-4666-8666-666666666666", "77777777-7777-4777-8777-777777777777"),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.org.slug).toBe("acme");
    expect(result.value.org.createdAt.toISOString()).toBe(at.toISOString());
    expect(result.value.member.subjectId).toBe("usr_owner");
    expect(result.value.roleAssignment.role).toBe("owner");
    expect(count("membership_organization_members")).toBe(1);
    expect(count("membership_role_assignments")).toBe(1);
  });

  it("answers a taken slug with a conflict and leaves no orphan member or role", async () => {
    const repo = createMembershipRepository(executor);
    const first = await repo.bootstrapOrganization(
      bootstrapInput(orgId, "acme", "66666666-6666-4666-8666-666666666666", "77777777-7777-4777-8777-777777777777"),
    );
    expect(first.ok).toBe(true);

    const again = await repo.bootstrapOrganization(
      bootstrapInput("88888888-8888-4888-8888-888888888888", "acme", "99999999-9999-4999-8999-999999999999", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"),
    );
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.error.kind).toBe("conflict");
    expect(count("membership_organizations")).toBe(1);
    expect(count("membership_organization_members")).toBe(1);
    expect(count("membership_role_assignments")).toBe(1);
  });

  it("appends an event and its audit entry together", async () => {
    const repo = createEventsRepository(executor);
    const result = await repo.appendEventWithAudit({
      event: {
        id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        type: "organization.created", version: 1, source: "membership-worker", occurredAt: at,
        actorType: "user", actorId: "usr_owner", orgId,
        subjectKind: "organization", subjectId: orgId, subjectName: "acme",
        requestId: "req_test", payload: { name: "acme" },
      },
      audit: { id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", category: "membership", description: "Organization created" },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.event.type).toBe("organization.created");
    expect(result.value.event.payload).toEqual({ name: "acme" });
    expect(result.value.audit.eventId).toBe("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
    expect(result.value.audit.category).toBe("membership");
    expect(count("events_event_log")).toBe(1);
    expect(count("events_audit_entries")).toBe(1);

    const replay = await repo.appendEventWithAudit({
      event: {
        id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        type: "organization.created", version: 1, source: "membership-worker", occurredAt: at,
        actorType: "user", actorId: "usr_owner", orgId,
        subjectKind: "organization", subjectId: orgId, requestId: "req_test", payload: {},
      },
      audit: { id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" },
    });
    expect(replay.ok).toBe(false);
    if (!replay.ok) expect(replay.error.kind).toBe("conflict");
    expect(count("events_audit_entries")).toBe(1);
  });

  it("accepts an invitation into a member and its role, once", async () => {
    const repo = createMembershipRepository(executor);
    expect((await repo.bootstrapOrganization(
      bootstrapInput(orgId, "acme", "66666666-6666-4666-8666-666666666666", "77777777-7777-4777-8777-777777777777"),
    )).ok).toBe(true);
    const invited = await repo.createInvitation({
      id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", orgId, email: "Bo@Example.com", emailLower: "bo@example.com",
      role: "builder", tokenHash: "hash-1", invitedBy: "usr_owner",
      expiresAt: new Date("2026-02-01T00:00:00.000Z"), createdAt: at,
    });
    expect(invited.ok).toBe(true);

    const input = {
      tokenHash: "hash-1", orgId, emailLower: "bo@example.com",
      memberId: "ffffffff-ffff-4fff-8fff-ffffffffffff", roleAssignmentId: "12121212-1212-4212-8212-121212121212",
      subjectId: "usr_bo", subjectType: "user", acceptedAt: new Date("2026-01-02T00:00:00.000Z"),
    };
    const accepted = await repo.acceptInvitation(input);
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    expect(accepted.value.invitation.status).toBe("accepted");
    expect(accepted.value.member.subjectId).toBe("usr_bo");
    expect(accepted.value.roleAssignment.role).toBe("builder");
    expect(count("membership_organization_members")).toBe(2);

    const twice = await repo.acceptInvitation({
      ...input, memberId: "13131313-1313-4313-8313-131313131313", roleAssignmentId: "14141414-1414-4414-8414-141414141414",
    });
    expect(twice.ok).toBe(false);
    expect(count("membership_organization_members")).toBe(2);
    expect(count("membership_role_assignments")).toBe(2);
  });
});

describe("400_mcp_store_capabilities (DS-5)", () => {
  const apply = (db: DatabaseSync, dir: string) => {
    for (const statement of splitStatements(readFileSync(join(MIGRATIONS_ROOT, dir, "up.sql"), "utf8"))) db.exec(statement);
  };

  it("keeps every existing capability row and accepts store.read and store.write", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON");
    const dirs = migrationDirs();
    const at = dirs.indexOf("400_mcp_store_capabilities");
    expect(at).toBeGreaterThan(0);
    for (const dir of dirs.slice(0, at)) apply(db, dir);

    const ins = db.prepare("INSERT INTO agent_mcp_capabilities (org_id, project_id, capability, mode, updated_at) VALUES (?, ?, ?, ?, ?)");
    const rows = [
      ["o1", "p1", "slack.read", "off", "2026-01-01T00:00:00.000Z"],
      ["o1", "p1", "slack.post", "approve", "2026-01-02T00:00:00.000Z"],
      ["o1", "p1", "agent.ask", "allow", "2026-01-03T00:00:00.000Z"],
      ["o2", "p2", "tools.use", "off", "2026-01-04T00:00:00.000Z"],
    ];
    for (const r of rows) ins.run(...r);
    expect(() => ins.run("o1", "p1", "store.read", "allow", "x")).toThrow(/CHECK/);

    apply(db, "400_mcp_store_capabilities");
    const after = db.prepare("SELECT org_id, project_id, capability, mode, updated_at FROM agent_mcp_capabilities ORDER BY updated_at").all();
    expect(after.map((r: any) => [r.org_id, r.project_id, r.capability, r.mode, r.updated_at])).toEqual(rows);
    ins.run("o1", "p1", "store.read", "off", "2026-02-01T00:00:00.000Z");
    db.prepare("INSERT INTO agent_mcp_capabilities (org_id, project_id, capability, mode) VALUES ('o1', 'p1', 'store.write', 'allow')").run();
    expect(() => ins.run("o1", "p1", "store.admin", "allow", "x")).toThrow(/CHECK/);
    // The primary key survived the rebuild.
    expect(() => ins.run("o1", "p1", "slack.read", "allow", "x")).toThrow(/UNIQUE|PRIMARY/);
    db.close();
  });
});

describe("450_mcp_job_capabilities (JB-7)", () => {
  const apply = (db: DatabaseSync, dir: string) => {
    for (const statement of splitStatements(readFileSync(join(MIGRATIONS_ROOT, dir, "up.sql"), "utf8"))) db.exec(statement);
  };

  it("keeps every existing capability row and accepts jobs.read, jobs.write and jobs.run", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON");
    const dirs = migrationDirs();
    const at = dirs.indexOf("450_mcp_job_capabilities");
    expect(at).toBeGreaterThan(0);
    for (const dir of dirs.slice(0, at)) apply(db, dir);

    const ins = db.prepare("INSERT INTO agent_mcp_capabilities (org_id, project_id, capability, mode, updated_at) VALUES (?, ?, ?, ?, ?)");
    const rows = [
      ["o1", "p1", "slack.post", "approve", "2026-01-02T00:00:00.000Z"],
      ["o1", "p1", "store.write", "allow", "2026-01-03T00:00:00.000Z"],
      ["o2", "p2", "tools.use", "off", "2026-01-04T00:00:00.000Z"],
    ];
    for (const r of rows) ins.run(...r);
    expect(() => ins.run("o1", "p1", "jobs.read", "allow", "x")).toThrow(/CHECK/);

    apply(db, "450_mcp_job_capabilities");
    const after = db.prepare("SELECT org_id, project_id, capability, mode, updated_at FROM agent_mcp_capabilities ORDER BY updated_at").all();
    expect(after.map((r: any) => [r.org_id, r.project_id, r.capability, r.mode, r.updated_at])).toEqual(rows);
    for (const cap of ["jobs.read", "jobs.write", "jobs.run"]) ins.run("o1", "p1", cap, "off", "2026-02-01T00:00:00.000Z");
    expect(() => ins.run("o1", "p1", "jobs.admin", "allow", "x")).toThrow(/CHECK/);
    expect(() => ins.run("o1", "p1", "jobs.run", "sometimes", "x")).toThrow(/CHECK/);
    expect(() => ins.run("o1", "p1", "slack.post", "allow", "x")).toThrow(/UNIQUE|PRIMARY/);
    db.close();
  });
});

describe("460_relay_job_events (JB-10)", () => {
  const apply = (db: DatabaseSync, dir: string) => {
    for (const statement of splitStatements(readFileSync(join(MIGRATIONS_ROOT, dir, "up.sql"), "utf8"))) db.exec(statement);
  };

  it("keeps every relay event with its seq and collapse key, and accepts kind job", () => {
    const db = new DatabaseSync(":memory:");
    const dirs = migrationDirs();
    const at = dirs.indexOf("460_relay_job_events");
    expect(at).toBeGreaterThan(0);
    for (const dir of dirs.slice(0, at)) apply(db, dir);

    const ins = db.prepare("INSERT INTO agent_relay_events (seq, relay_id, kind, text, ts, created_at, collapse_key) VALUES (?, ?, ?, ?, ?, ?, ?)");
    ins.run(7, "r1", "reply", "hi", "1.1", "2026-01-01T00:00:00.000Z", null);
    ins.run(9, "r1", "store", "{}", "e9", "2026-01-01T00:00:01.000Z", "drafts/k");
    expect(() => ins.run(10, "r1", "job", "{}", "e10", "x", null)).toThrow(/CHECK/);

    apply(db, "460_relay_job_events");
    expect(db.prepare("SELECT seq, relay_id, kind, text, ts, collapse_key FROM agent_relay_events ORDER BY seq").all().map((r: any) => [r.seq, r.kind, r.collapse_key])).toEqual([
      [7, "reply", null],
      [9, "store", "drafts/k"],
    ]);
    db.prepare("INSERT INTO agent_relay_events (relay_id, kind, text, ts) VALUES ('r1', 'job', '{}', 'job:f1')").run();
    expect((db.prepare("SELECT seq FROM agent_relay_events WHERE kind = 'job'").get() as any).seq).toBe(10);
    expect(() => db.prepare("INSERT INTO agent_relay_events (relay_id, kind, ts) VALUES ('r1', 'other', 'x')").run()).toThrow(/CHECK/);
    expect(() => db.prepare("INSERT INTO agent_relay_events (relay_id, kind, text, ts) VALUES ('r1', 'job', '{}', 'job:f1')").run()).toThrow(/UNIQUE/);
    db.close();
  });
});

describe("470_agent_runs_job (JB-11)", () => {
  const apply = (db: DatabaseSync, dir: string) => {
    for (const statement of splitStatements(readFileSync(join(MIGRATIONS_ROOT, dir, "up.sql"), "utf8"))) db.exec(statement);
  };

  it("keeps every run with its columns, and accepts source job, a fire id and timed_out", () => {
    const db = new DatabaseSync(":memory:");
    const dirs = migrationDirs();
    const at = dirs.indexOf("470_agent_runs_job");
    expect(at).toBeGreaterThan(0);
    for (const dir of dirs.slice(0, at)) apply(db, dir);

    db.prepare("INSERT INTO agent_runs (id, org_id, project_id, source, status, tokens_in, started_at, mcp_client_id) VALUES ('r1', 'o', 'p', 'api', 'completed', 12, '2026-01-01T00:00:00.000Z', 'c1')").run();
    expect(() => db.prepare("INSERT INTO agent_runs (id, org_id, project_id, source) VALUES ('r2', 'o', 'p', 'job')").run()).toThrow(/CHECK/);

    apply(db, "470_agent_runs_job");
    expect(db.prepare("SELECT id, source, status, tokens_in, started_at, mcp_client_id, job_fire_id FROM agent_runs").all()).toEqual([
      { id: "r1", source: "api", status: "completed", tokens_in: 12, started_at: "2026-01-01T00:00:00.000Z", mcp_client_id: "c1", job_fire_id: null },
    ]);
    db.prepare("INSERT INTO agent_runs (id, org_id, project_id, source, status, job_fire_id) VALUES ('r2', 'o', 'p', 'job', 'timed_out', 'f1')").run();
    expect(() => db.prepare("INSERT INTO agent_runs (id, org_id, project_id, source) VALUES ('r3', 'o', 'p', 'cron')").run()).toThrow(/CHECK/);
    expect(() => db.prepare("INSERT INTO agent_runs (id, org_id, project_id, status) VALUES ('r4', 'o', 'p', 'paused')").run()).toThrow(/CHECK/);
    const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'agent_runs'").all() as any[]).map((r) => r.name).sort();
    expect(indexes).toEqual(["idx_agent_runs_fire", "idx_agent_runs_org", "idx_agent_runs_project", "sqlite_autoindex_agent_runs_1"].sort());
    db.close();
  });
});

describe("sharing a store with another agent (DS-7)", () => {
  const ORG = "aaaaaaaa-0000-4000-8000-000000000001";
  const OTHER = "bbbbbbbb-0000-4000-8000-000000000002";
  const A = "a0000000-0000-4000-8000-00000000000a";
  const B = "b0000000-0000-4000-8000-00000000000b";
  const C = "c0000000-0000-4000-8000-00000000000c";
  const X = "d0000000-0000-4000-8000-00000000000d"; // another org's agent
  let db: DatabaseSync;
  let ex: ReturnType<typeof createSqlExecutor>;
  let repo: ReturnType<typeof createDatastoreRepository>;
  const access = (actor: string, op: "read" | "write" | "manage", owner = A, orgId = ORG) =>
    checkStoreAccess(ex, { orgId, actorProjectId: actor, ownerProjectId: owner, store: "drafts", op });

  beforeEach(async () => {
    db = migratedDatabase();
    ex = createSqlExecutor(d1Over(db));
    repo = createDatastoreRepository(ex);
    clearStoreCallCaches();
    const p = db.prepare("INSERT INTO projects_projects (id, org_id, name, slug, slug_lower) VALUES (?, ?, ?, ?, ?)");
    p.run(A, ORG, "Agent A", "a", "a");
    p.run(B, ORG, "Agent B", "b", "b");
    p.run(C, ORG, "Agent C", "c", "c");
    p.run(X, OTHER, "Theirs", "x", "x");
    await repo.createStore({ orgId: ORG, projectId: A, name: "drafts", createdBy: null });
  });
  afterEach(() => db.close());

  it("no share is denied; the owner is own", async () => {
    expect(await access(A, "manage")).toBe("own");
    expect(await access(B, "read")).toBe("denied");
    expect(await access(B, "write")).toBe("denied");
  });

  it("read allows get and list only; write adds put, update and delete; never managing or sharing on", async () => {
    await repo.putShare({ orgId: ORG, ownerProjectId: A, store: "drafts", granteeProjectId: B, access: "read", createdBy: null });
    const r = await access(B, "read");
    expect(r).toBe("shared-read");
    expect(storeAccessAllows(r, "read")).toBe(true);
    expect(storeAccessAllows(r, "write")).toBe(false);
    expect(await access(B, "manage")).toBe("denied");
    await expect(prepareStoreCall(ex, { orgId: ORG, actorProjectId: B, ownerProjectId: A, op: "put", store: "drafts" })).rejects.toMatchObject({ code: "forbidden" });
    await expect(prepareStoreCall(ex, { orgId: ORG, actorProjectId: B, ownerProjectId: A, op: "get", store: "drafts" })).resolves.toMatchObject({ access: "shared-read", limits: null });

    const changed = await repo.putShare({ orgId: ORG, ownerProjectId: A, store: "drafts", granteeProjectId: B, access: "write", createdBy: null });
    expect(changed?.changed).toBe(true);
    const w = await access(B, "write");
    expect(w).toBe("shared-write");
    expect(storeAccessAllows(w, "write")).toBe(true);
    expect(storeAccessAllows(w, "manage")).toBe(false);
    for (const op of ["put", "update", "delete"] as const) {
      await expect(prepareStoreCall(ex, { orgId: ORG, actorProjectId: B, ownerProjectId: A, op, store: "drafts" })).resolves.toMatchObject({ access: "shared-write", createdRow: false });
    }
    for (const op of ["delete_store", "create_store"] as const) {
      await expect(prepareStoreCall(ex, { orgId: ORG, actorProjectId: B, ownerProjectId: A, op, store: "drafts" })).rejects.toBeInstanceOf(StoreRefusal);
    }
    // A grantee cannot make a new store in the owner's DO by writing.
    await expect(prepareStoreCall(ex, { orgId: ORG, actorProjectId: B, ownerProjectId: A, op: "put", store: "other" })).rejects.toMatchObject({ code: "not_found" });
    // The share is B's alone; C still has none.
    expect(await access(C, "read")).toBe("denied");
  });

  it("a share across orgs is refused, and a revoke applies to the next call", async () => {
    expect(await repo.putShare({ orgId: ORG, ownerProjectId: A, store: "drafts", granteeProjectId: X, access: "write", createdBy: null })).toBeNull();
    expect(await repo.putShare({ orgId: ORG, ownerProjectId: A, store: "drafts", granteeProjectId: A, access: "write", createdBy: null })).toBeNull();
    // Even a row written by hand across orgs grants nothing: both agents must be in the share's org.
    db.prepare("INSERT INTO agent_store_shares (org_id, owner_project_id, store, grantee_project_id, access) VALUES (?, ?, 'drafts', ?, 'write')").run(ORG, A, X);
    expect(await access(X, "read", A, ORG)).toBe("denied");
    expect(await access(X, "read", A, OTHER)).toBe("denied");

    await repo.putShare({ orgId: ORG, ownerProjectId: A, store: "drafts", granteeProjectId: B, access: "read", createdBy: null });
    expect(await access(B, "read")).toBe("shared-read");
    expect(await repo.removeShare(ORG, A, "drafts", B)).toBe(true);
    expect(await access(B, "read")).toBe("denied");
    expect(await repo.removeShare(ORG, A, "drafts", B)).toBe(false);
  });

  it("lists stores shared with an agent, and drops shares when either agent is archived or the store goes", async () => {
    await repo.putShare({ orgId: ORG, ownerProjectId: A, store: "drafts", granteeProjectId: B, access: "read", createdBy: null });
    await repo.putShare({ orgId: ORG, ownerProjectId: A, store: "drafts", granteeProjectId: C, access: "write", createdBy: null });
    expect(await sharedStores(ex, ORG, B)).toEqual([{ agent: `prj_${A.replace(/-/g, "")}`, agentName: "Agent A", name: "drafts", access: "read", items: 0, bytes: 0 }]);

    const projects = createProjectsRepository(ex);
    expect((await projects.archiveProject(asUuid(ORG), asUuid(B), new Date())).ok).toBe(true);
    expect(await access(B, "read")).toBe("denied");
    expect(db.prepare("SELECT grantee_project_id AS g FROM agent_store_shares").all()).toEqual([{ g: C }]);

    await repo.removeStoreShares(ORG, A, "drafts");
    expect(await repo.listShares(ORG, A, "drafts")).toEqual([]);
  });
});

describe("420_agent_store_schemas (DS-9)", () => {
  const ORG = "aaaaaaaa-0000-4000-8000-000000000001";
  const A = "a0000000-0000-4000-8000-00000000000a";

  it("keeps every store, adds the schema at version 0, and setSchema bumps the version on each change", async () => {
    const apply = (db: DatabaseSync, dir: string) => {
      for (const statement of splitStatements(readFileSync(join(MIGRATIONS_ROOT, dir, "up.sql"), "utf8"))) db.exec(statement);
    };
    const raw = new DatabaseSync(":memory:");
    raw.exec("PRAGMA foreign_keys = ON");
    const dirs = migrationDirs();
    const at = dirs.indexOf("420_agent_store_schemas");
    expect(at).toBeGreaterThan(0);
    for (const dir of dirs.slice(0, at)) apply(raw, dir);
    raw.prepare("INSERT INTO agent_stores (org_id, project_id, name, description, item_count, bytes) VALUES (?, ?, ?, ?, ?, ?)").run(ORG, A, "settings", "Release settings", 3, 120);
    apply(raw, "420_agent_store_schemas");
    expect(raw.prepare("SELECT name, description, item_count, bytes, schema_json, schema_version FROM agent_stores").all()).toEqual([
      { name: "settings", description: "Release settings", item_count: 3, bytes: 120, schema_json: null, schema_version: 0 },
    ]);
    expect(() => raw.prepare("UPDATE agent_stores SET schema_json = ?").run("x".repeat(16385))).toThrow(/CHECK/);
    raw.close();

    const db = migratedDatabase();
    const repo = createDatastoreRepository(createSqlExecutor(d1Over(db)));
    await repo.createStore({ orgId: ORG, projectId: A, name: "settings", createdBy: null });
    expect(await repo.getStore(ORG, A, "settings")).toMatchObject({ schemaJson: null, schemaVersion: 0 });
    expect(await repo.setSchema(ORG, A, "settings", '{"type":"object"}')).toMatchObject({ schemaJson: '{"type":"object"}', schemaVersion: 1 });
    expect(await repo.setSchema(ORG, A, "settings", null)).toMatchObject({ schemaJson: null, schemaVersion: 2 });
    // Another org's call, a missing store or one being deleted changes nothing.
    expect(await repo.setSchema("bbbbbbbb-0000-4000-8000-000000000002", A, "settings", "{}")).toBeNull();
    expect(await repo.setSchema(ORG, A, "nope", "{}")).toBeNull();
    await repo.markDeleted(ORG, A, "settings");
    expect(await repo.setSchema(ORG, A, "settings", "{}")).toBeNull();
    db.close();
  });
});

describe("480_identity_cli_device_grants (CLI-1)", () => {
  const at = new Date("2026-12-20T12:00:00.000Z");
  const later = new Date("2026-12-20T12:10:00.000Z");
  const input = (id: string, userCode: string, hash: string) => ({
    id,
    deviceCodeHash: hash,
    userCode,
    clientName: "desky 0.1.0",
    clientHost: "laptop",
    createdAt: at,
    expiresAt: later,
  });

  it("decides a pending grant once and redeems an approved grant once", async () => {
    const db = migratedDatabase();
    const repo = createCliDeviceRepository(createSqlExecutor(d1Over(db)));
    const created = await repo.create(input("g1", "BCDFGHJK", "h1"));
    expect(created.ok && created.value.status).toBe("pending");

    const pending = await repo.getPendingByUserCode("BCDFGHJK");
    expect(pending.ok && pending.value.id).toBe("g1");

    // Pending cannot be redeemed.
    expect((await repo.redeem("g1", "s1", at)).ok).toBe(false);

    const approved = await repo.decide("g1", "approved", "u1", at);
    expect(approved.ok && approved.value.userId).toBe("u1");
    // A second decision (racing tab, or a deny after approve) loses.
    expect((await repo.decide("g1", "denied", "u2", at)).ok).toBe(false);
    // No longer pending, so the code no longer resolves.
    expect((await repo.getPendingByUserCode("BCDFGHJK")).ok).toBe(false);

    const redeemed = await repo.redeem("g1", "s1", at);
    expect(redeemed.ok && redeemed.value.status).toBe("redeemed");
    expect((await repo.redeem("g1", "s2", at)).ok).toBe(false);

    const byHash = await repo.getByDeviceCodeHash("h1");
    expect(byHash.ok && byHash.value.sessionId).toBe("s1");
    db.close();
  });

  it("keeps user codes unique among pending grants only, and drops expired ones", async () => {
    const db = migratedDatabase();
    const repo = createCliDeviceRepository(createSqlExecutor(d1Over(db)));
    expect((await repo.create(input("g1", "BCDFGHJK", "h1"))).ok).toBe(true);
    const dup = await repo.create(input("g2", "BCDFGHJK", "h2"));
    expect(!dup.ok && dup.error.kind).toBe("conflict");
    const dupHash = await repo.create(input("g3", "CDFGHJKL", "h1"));
    expect(!dupHash.ok && dupHash.error.kind).toBe("conflict");

    await repo.decide("g1", "denied", "u1", at);
    expect((await repo.create(input("g4", "BCDFGHJK", "h4"))).ok).toBe(true);

    const removed = await repo.deleteExpired(new Date("2026-12-21T00:00:00.000Z"));
    expect(removed.ok && removed.value).toBe(2);
    expect(() => db.prepare("INSERT INTO identity_cli_device_grants (id, device_code_hash, user_code, status, created_at, expires_at) VALUES ('x', 'hx', 'AAAA', 'done', 'a', 'b')").run()).toThrow(/CHECK/);
    db.close();
  });
});
