import { Agentdesk } from "@saas/sdk";
import type { DatastoreListedStore } from "@saas/sdk";
import { wrap } from "@web-console-next/lib/api";
import {
  STORE_NAME,
  changeLine,
  checkKey,
  conflictOf,
  dataControls,
  editorText,
  exportFileName,
  formatBytes,
  parseEditor,
  parseSchemaEditor,
  saveVersion,
  schemaCheckLine,
  schemaErrorsOf,
  schemaText,
  shareCandidates,
  toNdjson,
  usageFraction,
  usageLine,
  valuePreview,
  writerLabel,
  type ItemRow,
} from "@web-console-next/components/agents/builder/data-model";

// agentdesk-agent-datastore DS-8: the agent builder's Data tab (design §8).
// The React view only wires these: stores and items come from the API, a
// save sends the version the editor opened as If-Match, a 409 shows what
// the item is now, a viewer sees no edit controls, export writes NDJSON.

interface Call {
  url: string;
  init: RequestInit;
}
function scripted(bodies: Array<{ status: number; body: unknown; raw?: string }>) {
  const calls: Call[] = [];
  let i = 0;
  const fetch = (async (input: unknown, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    const r = bodies[Math.min(i++, bodies.length - 1)]!;
    if (r.raw !== undefined) return new Response(r.raw, { status: r.status, headers: { "content-type": "application/x-ndjson" } });
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json" } });
  }) as typeof globalThis.fetch;
  return { client: new Agentdesk({ baseUrl: "https://api.test", fetch }), calls };
}
const ok = (data: unknown, meta: Record<string, unknown> = {}) => ({ status: 200, body: { data, meta: { requestId: "req_x", cursor: null, ...meta } } });
const header = (c: Call, name: string) => new Headers(c.init.headers).get(name);

const own = (name: string, itemCount: number, bytes: number): DatastoreListedStore =>
  ({ access: "own", name, description: null, itemCount, bytes, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" }) as DatastoreListedStore;
const shared = (name: string): DatastoreListedStore => ({ access: "read", name, owner: { id: "prj_fin", name: "Finance" }, itemCount: 9, bytes: 900 }) as DatastoreListedStore;
const item = (key: string, version: number, value: unknown = { key }): ItemRow => ({ store: "notes", key, value, version, updatedAt: "2026-12-01T00:00:00Z", updatedBy: "run:run_1", expiresAt: null });
const LIMITS = { stores: 10, agentBytes: 10 * 1024 * 1024, agentItems: 10000, itemBytes: 65536, writesMonthly: 100000 };

describe("the Data tab (DS-8)", () => {
  it("renders stores and their usage against the plan from the API", async () => {
    const { client, calls } = scripted([ok([own("notes", 2, 1536), shared("facts")], { canWrite: true, limits: LIMITS })]);
    const r = await wrap(() => client.datastore.storesOverview("org_1", "prj_1"));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(calls[0]!.url).toBe("https://api.test/v1/organizations/org_1/projects/prj_1/datastore");
    expect(r.data.stores.map((s) => s.name)).toEqual(["notes", "facts"]);
    // Usage counts the agent's own stores only; a shared store is its owner's.
    expect(usageLine(r.data.stores, r.data.limits)).toBe("1 of 10 stores · 1.5 KB of 10 MB · 2 of 10,000 items");
    expect(usageFraction(r.data.stores, r.data.limits)).toBeCloseTo(0.1);
    expect(usageLine([own("notes", 1, 10)], null)).toBe("1 store · 10 B · 1 item");
    expect(usageFraction([own("notes", 1, 10)], null)).toBeNull();
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(20 * 1024 * 1024)).toBe("20 MB");
  });

  it("renders a page of items with a value preview, and asks for the next page with the cursor", async () => {
    const { client, calls } = scripted([ok([item("release_day", 2, "Thursday"), item("owner", 1, { name: "Ana", team: "ops" })], { cursor: "c2" }), ok([item("zeta", 1)])]);
    const page = await client.datastore.listPage("org_1", "prj_1", "notes", { prefix: "r", limit: 50 });
    expect(page.items).toHaveLength(2);
    expect(page.cursor).toBe("c2");
    expect(calls[0]!.url).toContain("/datastore/notes/items?");
    expect(calls[0]!.url).toContain("prefix=r");
    expect(valuePreview(page.items[0]!.value)).toBe('"Thursday"');
    expect(valuePreview(page.items[1]!.value)).toBe('{"name":"Ana","team":"ops"}');
    expect(valuePreview("x".repeat(200), 20)).toHaveLength(20);
    expect(writerLabel(page.items[0]!.updatedBy)).toBe("the agent (a run)");
    await client.datastore.listPage("org_1", "prj_1", "notes", { limit: 50, cursor: page.cursor! });
    expect(calls[1]!.url).toContain("cursor=c2");
  });

  it("saves with If-Match on the version the editor opened, and If-None-Match: * for a new item", async () => {
    const opened = item("release_day", 2, "Thursday");
    const { client, calls } = scripted([ok({ item: item("release_day", 3, "Friday"), created: false }), ok({ item: item("fresh", 1), created: true })]);
    const edit = parseEditor(editorText("Friday"));
    expect(edit).toEqual({ ok: true, value: "Friday" });
    if (!edit.ok) return;
    const saved = await wrap(() => client.datastore.put("org_1", "prj_1", "notes", opened.key, edit.value, { ifVersion: saveVersion(opened) }));
    expect(saved.ok).toBe(true);
    expect(calls[0]!.init.method).toBe("PUT");
    expect(header(calls[0]!, "if-match")).toBe("2");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ value: "Friday" });

    await wrap(() => client.datastore.put("org_1", "prj_1", "notes", "fresh", {}, { ifVersion: saveVersion(null) }));
    expect(header(calls[1]!, "if-none-match")).toBe("*");
    expect(header(calls[1]!, "if-match")).toBeNull();
  });

  it("shows a 409 as a conflict with what the item is now, and keeps the person's edit", async () => {
    const { client } = scripted([
      { status: 409, body: { error: { code: "version_conflict", message: "Item is at version 4", details: { current: { version: 4, value: "Monday" } }, requestId: "req_x" } } },
    ]);
    const r = await wrap(() => client.datastore.put("org_1", "prj_1", "notes", "release_day", "Friday", { ifVersion: 2 }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.status).toBe(409);
    expect(conflictOf(r.error)).toEqual({ version: 4, value: "Monday" });
    // Created meanwhile or deleted: a conflict without a value to show.
    expect(conflictOf({ code: "version_conflict", details: {} })).toEqual({ version: 0, value: undefined });
    // Anything else is an ordinary error, not a conflict.
    expect(conflictOf({ code: "quota_exceeded", details: {} })).toBeNull();
    expect(conflictOf(null)).toBeNull();
  });

  it("refuses to save what is not JSON or has no key", () => {
    expect(parseEditor("{ nope")).toMatchObject({ ok: false });
    expect(parseEditor("   ")).toMatchObject({ ok: false });
    expect(parseEditor("null")).toEqual({ ok: true, value: null });
    expect(checkKey("")).toMatch(/enter a key/i);
    expect(checkKey("k".repeat(257))).toMatch(/256/);
    expect(checkKey("draft:int-229")).toBeNull();
    expect(STORE_NAME.test("notes")).toBe(true);
    expect(STORE_NAME.test("Notes")).toBe(false);
    expect(STORE_NAME.test("1st")).toBe(false);
  });

  it("gives a viewer no edit, share or delete controls, and a shared store none either", () => {
    const viewer = dataControls(false, own("notes", 1, 1));
    expect(viewer).toEqual({ createStore: false, deleteStore: false, editItems: false, share: false, export: true });
    expect(dataControls(true, own("notes", 1, 1))).toEqual({ createStore: true, deleteStore: true, editItems: true, share: true, export: true });
    const sharedStore = dataControls(true, shared("facts"));
    expect(sharedStore).toMatchObject({ deleteStore: false, editItems: false, share: false, export: false });
    expect(dataControls(false, null).createStore).toBe(false);
  });

  it("exports the store as NDJSON, one item per line, under the agent's and store's names", async () => {
    const lines = [item("a", 1), item("b", 2, [1, 2])];
    const { client, calls } = scripted([{ status: 200, body: null, raw: lines.map((l) => JSON.stringify(l)).join("\n") + "\n" }]);
    const all: ItemRow[] = [];
    for await (const i of client.datastore.export("org_1", "prj_1", "notes")) all.push(i as ItemRow);
    expect(calls[0]!.url).toContain("/datastore/notes/export");
    const text = toNdjson(all);
    expect(text.endsWith("\n")).toBe(true);
    expect(text.trimEnd().split("\n").map((l) => JSON.parse(l) as ItemRow)).toEqual(lines);
    expect(toNdjson([])).toBe("");
    expect(exportFileName("Release Bot!", "notes")).toBe("release-bot-notes.ndjson");
    expect(exportFileName("¿?", "notes")).toBe("agent-notes.ndjson");
  });

  it("offers the org's other agents not yet shared with, and reads the change log for people", () => {
    const agents = [
      { id: "prj_1", name: "Self" },
      { id: "prj_b", name: "Billing" },
      { id: "prj_a", name: "Analyst" },
    ];
    expect(shareCandidates(agents, "prj_1", [{ agent: "prj_b" }]).map((a) => a.id)).toEqual(["prj_a"]);
    expect(changeLine({ seq: 3, op: "put", key: "release_day", version: 2, by: "user:usr_1", at: "t" } as never)).toBe("release_day set (v2) by a person");
    expect(changeLine({ seq: 4, op: "delete", key: "old", version: 0, by: "mcp:claude", at: "t" } as never)).toBe("old deleted by an MCP client");
  });
});

describe("the store's schema in the Data tab (DS-9)", () => {
  it("edits a schema as text: empty clears it, and only an object or boolean up to 16 KB is one", () => {
    expect(schemaText(null)).toBe("");
    expect(schemaText({ type: "object" })).toBe('{\n  "type": "object"\n}');
    expect(parseSchemaEditor("  ")).toEqual({ ok: true, value: null });
    expect(parseSchemaEditor('{"type":"object"}')).toEqual({ ok: true, value: { type: "object" } });
    expect(parseSchemaEditor("true")).toEqual({ ok: true, value: true });
    expect(parseSchemaEditor("[1]")).toMatchObject({ ok: false });
    expect(parseSchemaEditor('"object"')).toMatchObject({ ok: false });
    expect(parseSchemaEditor("{ nope")).toMatchObject({ ok: false });
    expect(parseSchemaEditor(JSON.stringify({ description: "x".repeat(17 * 1024) }))).toEqual({ ok: false, error: "A schema is at most 16 KB." });
  });

  it("saves the schema with PATCH and says how many items would not fit", async () => {
    const { client, calls } = scripted([ok({ name: "notes", schema: { type: "object" }, schemaVersion: 1, schemaCheck: { checked: 12, failing: 3, examples: [] } })]);
    const r = await wrap(() => client.datastore.updateStore("org_1", "prj_1", "notes", { schema: { type: "object" } }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(calls[0]!.init.method).toBe("PATCH");
    expect(schemaCheckLine(r.data.schemaCheck)).toBe("3 of 12 items do not fit. They stay as they are; only new writes are checked.");
    expect(schemaCheckLine({ checked: 12, failing: 0 })).toBe("All 12 items fit.");
    expect(schemaCheckLine({ checked: 1, failing: 0 })).toBe("The 1 item fits.");
    expect(schemaCheckLine(null)).toBeNull();
  });

  it("shows a 422 schema_invalid save as the errors, beside the person's edit", async () => {
    const { client } = scripted([
      { status: 422, body: { error: { code: "schema_invalid", message: "does not fit", details: { errors: [{ path: "/day", message: "Instance does not match any of [\"Fri\"]." }, { path: "", message: "Missing" }] }, requestId: "req_x" } } },
    ]);
    const r = await wrap(() => client.datastore.put("org_1", "prj_1", "notes", "release", { day: "Sun" }, { ifVersion: 1 }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(conflictOf(r.error)).toBeNull();
    expect(schemaErrorsOf(r.error)).toEqual(['/day: Instance does not match any of ["Fri"].', "(the value): Missing"]);
    expect(schemaErrorsOf({ code: "schema_invalid", details: {} })).toEqual(["The value does not fit the store's schema."]);
    expect(schemaErrorsOf({ code: "version_conflict", details: {} })).toBeNull();
  });
});
