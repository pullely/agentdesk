import { DatastoreError, SCHEMA_MAX_BYTES, checkSchemaShape, compileSchema, enforceSchema } from "@saas/agent-core/datastore";

// agentdesk-agent-datastore DS-9: what makes a store's JSON Schema (design
// §9), and the errors a refused write names.

describe("a store's JSON Schema (DS-9)", () => {
  it("accepts a draft 2020-12 object or boolean schema up to 16 KB", () => {
    expect(checkSchemaShape({ type: "object" })).toEqual({ ok: true, json: '{"type":"object"}' });
    expect(checkSchemaShape(true)).toMatchObject({ ok: true });
    expect(checkSchemaShape({ $schema: "https://json-schema.org/draft/2020-12/schema", type: ["string", "null"] })).toMatchObject({ ok: true });
    expect(checkSchemaShape({ $defs: { day: { enum: ["Mon"] } }, properties: { d: { $ref: "#/$defs/day" } } })).toMatchObject({ ok: true });
    // enum and const hold values: a "type" key inside one is data.
    expect(checkSchemaShape({ const: { type: "whatever" } })).toMatchObject({ ok: true });
  });

  it("refuses what is not a schema: too big, another draft, a bad type, an unresolved $ref", () => {
    const big = { description: "x".repeat(SCHEMA_MAX_BYTES) };
    expect(checkSchemaShape(big)).toEqual({ ok: false, error: "A schema is at most 16384 bytes." });
    expect(checkSchemaShape([{ type: "object" }])).toMatchObject({ ok: false });
    expect(checkSchemaShape("object")).toMatchObject({ ok: false });
    expect(checkSchemaShape(null)).toMatchObject({ ok: false });
    expect(checkSchemaShape({ $schema: "http://json-schema.org/draft-07/schema#" })).toEqual({ ok: false, error: "Only draft 2020-12 schemas are supported." });
    expect(checkSchemaShape({ properties: { a: { type: "text" } } })).toMatchObject({ ok: false, error: expect.stringMatching(/"type" must be one of/) });
    expect(checkSchemaShape({ $ref: "#/$defs/missing" })).toMatchObject({ ok: false, error: expect.stringMatching(/does not compile/) });
  });

  it("names the leaf errors, not the containers, in order", () => {
    const check = compileSchema(
      JSON.stringify({
        type: "object",
        properties: { day: { enum: ["Mon", "Fri"] }, tags: { type: "array", items: { type: "string" } } },
        additionalProperties: false,
      }),
    );
    expect(check({ day: "Fri", tags: ["a"] })).toEqual([]);
    expect(check({ day: "Sun", tags: ["a", 2], extra: 1 })).toEqual([
      { path: "/day", message: 'Instance does not match any of ["Mon","Fri"].' },
      { path: "/tags/1", message: 'Instance type "number" is invalid. Expected "string".' },
      { path: "", message: 'Property "extra" does not match additional properties schema.' },
    ]);
    expect(check("x")).toEqual([{ path: "", message: 'Instance type "string" is invalid. Expected "object".' }]);
  });

  it("refuses a value with schema_invalid and at most three errors", () => {
    const check = compileSchema(JSON.stringify({ type: "object", properties: { a: { type: "integer" }, b: { type: "integer" }, c: { type: "integer" }, d: { type: "integer" } } }));
    expect(() => enforceSchema(check, { a: 1 }, { store: "s", key: "k" })).not.toThrow();
    let caught: unknown;
    try {
      enforceSchema(check, { a: "1", b: "2", c: "3", d: "4" }, { store: "s", key: "k" });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(DatastoreError);
    const e = caught as DatastoreError;
    expect(e.code).toBe("schema_invalid");
    expect(e.message).toMatch(/store "s"'s schema: \/a /);
    expect(e.details).toMatchObject({ store: "s", key: "k" });
    expect((e.details!.errors as unknown[]).length).toBe(3);
  });
});
