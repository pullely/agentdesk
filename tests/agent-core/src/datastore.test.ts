import {
  DatastoreError,
  applyUpdate,
  checkKey,
  checkStoreName,
  compileWhere,
  decodeCursor,
  encodeCursor,
  itemBytes,
  mergePatch,
  parsePath,
  resolveLimits,
  secretKind,
} from "@saas/agent-core/datastore";

// agentdesk-agent-datastore DS-2: the datastore's pure rules.

describe("datastore rules", () => {
  it("store names and keys", () => {
    for (const ok of ["drafts", "processed_mail", "a", "settings-2", "a".repeat(40)]) expect(checkStoreName(ok)).toBe(ok);
    for (const bad of ["", "Drafts", "1st", "_x", "a".repeat(41), "a b", 3]) expect(() => checkStoreName(bad)).toThrow(DatastoreError);
    expect(checkKey("draft:int-229:ack-1")).toBe("draft:int-229:ack-1");
    expect(checkKey("ключ 🙂")).toBe("ключ 🙂");
    for (const bad of ["", "a\u0000b", "tab\there", "\u0085", "x".repeat(257), "\ud800"]) expect(() => checkKey(bad)).toThrow(DatastoreError);
  });

  it("size is the UTF-8 key plus the serialized value", () => {
    expect(itemBytes("k", JSON.stringify({ a: "é" }))).toBe(1 + 10);
  });

  it("cursors round-trip any key and refuse junk", () => {
    for (const key of ["a", "draft:int-229:ack-1", "ключ 🙂", "x".repeat(256)]) expect(decodeCursor(encodeCursor(key))).toBe(key);
    expect(decodeCursor(null)).toBeNull();
    expect(() => decodeCursor("!!")).toThrow(DatastoreError);
    expect(() => decodeCursor(encodeCursor("a").slice(0, 1))).toThrow(DatastoreError);
  });

  it("limits: missing fields fall back to the free plan; null means none", () => {
    expect(resolveLimits(undefined)).toEqual({ itemBytes: 65536, agentBytes: 10485760, agentItems: 10000, stores: 10 });
    expect(resolveLimits({ itemBytes: 1048576, stores: null })).toMatchObject({ itemBytes: 1048576, stores: null, agentItems: 10000 });
    expect(resolveLimits({ itemBytes: -1 } as never).itemBytes).toBe(65536);
  });
});

describe("datastore JSON", () => {
  it("JSON Merge Patch (RFC 7386 examples)", () => {
    const cases: Array<[unknown, unknown, unknown]> = [
      [{ a: "b" }, { a: "c" }, { a: "c" }],
      [{ a: "b" }, { b: "c" }, { a: "b", b: "c" }],
      [{ a: "b" }, { a: null }, {}],
      [{ a: "b", b: "c" }, { a: null }, { b: "c" }],
      [{ a: ["b"] }, { a: "c" }, { a: "c" }],
      [{ a: "c" }, { a: ["b"] }, { a: ["b"] }],
      [{ a: { b: "c" } }, { a: { b: "d", c: null } }, { a: { b: "d" } }],
      [{ a: [{ b: "c" }] }, { a: [1] }, { a: [1] }],
      [["a", "b"], ["c", "d"], ["c", "d"]],
      [{ a: "b" }, ["c"], ["c"]],
      [{ a: "foo" }, null, null],
      [{ a: "foo" }, "bar", "bar"],
      [{ e: null }, { a: 1 }, { e: null, a: 1 }],
      [[1, 2], { a: "b", c: null }, { a: "b" }],
      [{}, { a: { bb: { ccc: null } } }, { a: { bb: {} } }],
    ];
    for (const [target, patch, out] of cases) expect(mergePatch(target, patch)).toEqual(out);
    const target = { a: { b: 1 } };
    mergePatch(target, { a: { b: 2 } });
    expect(target).toEqual({ a: { b: 1 } });
  });

  it("paths are dotted, at most 5 deep, of safe names", () => {
    expect(parsePath("slack.ts")).toEqual(["slack", "ts"]);
    for (const bad of ["", "a..b", "a.b.c.d.e.f", "a'b", "$.a", "a[0]", 1]) expect(() => parsePath(bad)).toThrow(DatastoreError);
  });

  it("update merges, then increments, then appends", () => {
    expect(applyUpdate(undefined, { merge: { status: "draft" }, increment: { "n.sent": 2 }, append: { ids: "m_1" } })).toEqual({
      status: "draft",
      n: { sent: 2 },
      ids: ["m_1"],
    });
    expect(applyUpdate({ ids: ["a"], n: 1.5 }, { increment: { n: -0.5 }, append: { ids: ["b"] } })).toEqual({ ids: ["a", ["b"]], n: 1 });
    expect(() => applyUpdate({ a: "x" }, { increment: { "a.b": 1 } })).toThrow(expect.objectContaining({ code: "type_mismatch" }));
    expect(() => applyUpdate({}, { increment: { a: "1" } })).toThrow(expect.objectContaining({ code: "invalid" }));
    expect(() => applyUpdate({}, {})).toThrow(expect.objectContaining({ code: "invalid" }));
  });
});

describe("datastore where", () => {
  it("compiles to json_extract with bound parameters only", () => {
    const w = compileWhere([
      { path: "status", op: "eq", value: "sent" },
      { path: "slack.ts", op: "exists" },
      { path: "n", op: "gt", value: 3 },
      { path: "ok", op: "eq", value: true },
      { path: "tag", op: "in", value: ["a", "b"] },
    ]);
    expect(w.sql).toBe(
      "(json_extract(value, ?) = ?) AND (json_type(value, ?) IS NOT NULL) AND (json_extract(value, ?) > ?) AND (json_extract(value, ?) = ?) AND (json_extract(value, ?) IN (?, ?))",
    );
    expect(w.params).toEqual(['$."status"', "sent", '$."slack"."ts"', '$."n"', 3, '$."ok"', 1, '$."tag"', "a", "b"]);
    expect(w.sql).not.toContain("sent");
    expect(compileWhere(undefined)).toEqual({ sql: "1", params: [] });
  });

  it("refuses bad conditions", () => {
    for (const bad of [
      {},
      [{ path: "a", op: "like", value: "x" }],
      [{ path: "a", op: "eq", value: { b: 1 } }],
      [{ path: "a", op: "lt", value: true }],
      [{ path: "a", op: "in", value: [] }],
      [{ path: "a", op: "in", value: [null] }],
      Array.from({ length: 6 }, () => ({ path: "a", op: "exists" })),
    ]) {
      expect(() => compileWhere(bad)).toThrow(DatastoreError);
    }
  });
});

describe("datastore secret check", () => {
  it("names common credential shapes and lets ordinary text through", () => {
    expect(secretKind(JSON.stringify("-----BEGIN OPENSSH PRIVATE KEY-----\nabc"))).toBe("a PEM private key");
    expect(secretKind(JSON.stringify({ k: "sk-proj-abcdefghijklmnopqrstuv" }))).toBe("an sk- API key");
    expect(secretKind(JSON.stringify("xoxp-1234567890-abc"))).toBe("a Slack token");
    expect(secretKind(JSON.stringify("github_pat_" + "A1_".repeat(12)))).toBe("a GitHub token");
    expect(secretKind(JSON.stringify("AKIAIOSFODNN7EXAMPLE"))).toBe("an AWS access key");
    expect(secretKind(JSON.stringify("eyJ" + "a".repeat(60) + ".eyJ" + "b".repeat(30) + "." + "c".repeat(20)))).toBe("a JWT");
    for (const ok of ["task-sk-1", "ask-me", "eyJ.a.b", "xoxo-hugs", "AKIA", "risk-assessment-for-the-quarter-2026"]) {
      expect(secretKind(JSON.stringify({ note: ok }))).toBeNull();
    }
  });
});
