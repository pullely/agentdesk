import { jest } from "@jest/globals";
import { inflateSync } from "node:zlib";
import { route } from "@bots-worker/router";
import { crc32, encodePng, generatedAvatarPng, PNG_SIGNATURE, rasterizeAvatar } from "@bots-worker/avatar-png";
import type { Env } from "@bots-worker/env";
import { avatarColor } from "@saas/contracts/avatar";
import { d1Over, migratedDatabase } from "./sqlite-d1";

// agentdesk AD-48: the generated avatar PNG, the public avatar route, upload and reset.

const ORG = "aaaaaaaa-0000-4000-8000-000000000001";
const PRJ = "cccccccc-0000-4000-8000-000000000003";
const hex = (u: string) => u.replace(/-/g, "");
const org = `org_${hex(ORG)}`;
const prj = `prj_${hex(PRJ)}`;
const base = `/v1/organizations/${org}/projects/${prj}`;
const ORIGIN = "https://api.test";

/** The chunks of a PNG, its CRCs checked. */
function chunks(png: Uint8Array): { type: string; data: Uint8Array }[] {
  expect([...png.subarray(0, 8)]).toEqual([...PNG_SIGNATURE]);
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const out: { type: string; data: Uint8Array }[] = [];
  for (let o = 8; o < png.length; ) {
    const len = view.getUint32(o);
    const type = String.fromCharCode(...png.subarray(o + 4, o + 8));
    const data = png.subarray(o + 8, o + 8 + len);
    expect(view.getUint32(o + 8 + len)).toBe(crc32(png.subarray(o + 4, o + 8 + len)));
    out.push({ type, data });
    o += 12 + len;
  }
  return out;
}

/** Decode an 8-bit RGB PNG with filter-0 rows (what encodePng writes). */
function decode(png: Uint8Array): { width: number; height: number; rgb: Uint8Array } {
  const cs = chunks(png);
  expect(cs[0]!.type).toBe("IHDR");
  expect(cs[cs.length - 1]).toEqual({ type: "IEND", data: new Uint8Array(0) });
  const ihdr = new DataView(cs[0]!.data.buffer, cs[0]!.data.byteOffset, 13);
  const width = ihdr.getUint32(0);
  const height = ihdr.getUint32(4);
  expect([cs[0]!.data[8], cs[0]!.data[9]]).toEqual([8, 2]);
  const raw = new Uint8Array(inflateSync(Buffer.concat(cs.filter((c) => c.type === "IDAT").map((c) => Buffer.from(c.data)))));
  expect(raw.length).toBe(height * (width * 3 + 1));
  const rgb = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    expect(raw[y * (width * 3 + 1)]).toBe(0);
    rgb.set(raw.subarray(y * (width * 3 + 1) + 1, (y + 1) * (width * 3 + 1)), y * width * 3);
  }
  return { width, height, rgb };
}

const pixel = (img: { width: number; rgb: Uint8Array }, x: number, y: number) => {
  const o = (y * img.width + x) * 3;
  return [img.rgb[o], img.rgb[o + 1], img.rgb[o + 2]];
};
const rgbOf = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

describe("the PNG encoder (AD-48)", () => {
  it("writes a valid PNG: signature, IHDR, IDAT that inflates to the pixels, IEND", async () => {
    const rgb = new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0, 255, 10, 20, 30]);
    const png = await encodePng(2, 2, rgb);
    const img = decode(png);
    expect([img.width, img.height]).toEqual([2, 2]);
    expect([...img.rgb]).toEqual([...rgb]);
  });

  it("refuses a raster of the wrong size", async () => {
    await expect(encodePng(2, 2, new Uint8Array(5))).rejects.toThrow();
  });

  it("draws the bot in white on the agent's colour, 128×128", async () => {
    const img = decode(await generatedAvatarPng(prj));
    expect([img.width, img.height]).toEqual([128, 128]);
    const bg = rgbOf(avatarColor(prj));
    expect(pixel(img, 2, 2)).toEqual(bg); // background
    expect(pixel(img, 64, 50)).toEqual([255, 255, 255]); // the head
    expect(pixel(img, 50, 63)).toEqual(bg); // an eye
    expect(pixel(img, 64, 21)).toEqual([255, 255, 255]); // the antenna
    expect([...img.rgb]).toEqual([...rasterizeAvatar(prj)]);
  });
});

function setup(opts: { allow?: boolean } = {}) {
  const db = migratedDatabase();
  db.prepare("INSERT INTO projects_projects (id, org_id, name, slug, slug_lower) VALUES (?, ?, ?, ?, ?)").run(PRJ, ORG, "Ops bot", "ops", "ops");
  const policy = { fetch: jest.fn(async () => Response.json({ data: { allow: opts.allow ?? true } })) } as unknown as Fetcher;
  const env: Env = {
    ENVIRONMENT: "test",
    PUBLIC_API_ORIGIN: ORIGIN,
    PLATFORM_DB: d1Over(db) as unknown as D1Database,
    MEMBERSHIP_WORKER: { fetch: jest.fn(async () => Response.json({ data: { memberships: [] } })) } as unknown as Fetcher,
    POLICY_WORKER: policy,
  };
  return { env, db };
}

const ACTOR = { "x-actor-subject-id": "usr_00000000000040008000000000000009", "x-actor-subject-type": "user" };
const send = (env: Env, method: string, path: string, body?: BodyInit, headers: Record<string, string> = {}) =>
  route(new Request(`https://bots.internal${path}`, { method, headers: { ...ACTOR, ...headers }, ...(body !== undefined ? { body } : {}) }), env);
const anon = (env: Env, method: string, path: string) => route(new Request(`https://bots.internal${path}`, { method }), env);

const png = async () => encodePng(1, 1, new Uint8Array([1, 2, 3]));

describe("the public avatar route (AD-48)", () => {
  it("serves an agent's generated PNG with no session, cacheable", async () => {
    const { env } = setup();
    const r = await anon(env, "GET", `/v1/avatars/${prj}.png?v=g1`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("image/png");
    expect(r.headers.get("cache-control")).toContain("public");
    expect(r.headers.get("cache-control")).toContain("immutable");
    const body = new Uint8Array(await r.arrayBuffer());
    expect(decode(body).width).toBe(128);
    // Any other version is kept only briefly.
    expect((await anon(env, "GET", `/v1/avatars/${prj}.png`)).headers.get("cache-control")).toBe("public, max-age=300");
  });

  it("answers HEAD with the headers and no body", async () => {
    const { env } = setup();
    const r = await anon(env, "HEAD", `/v1/avatars/${prj}.png`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("image/png");
    expect((await r.arrayBuffer()).byteLength).toBe(0);
  });

  it("is read-only and 404s an unknown or archived agent", async () => {
    const { env, db } = setup();
    expect((await anon(env, "PUT", `/v1/avatars/${prj}.png`)).status).toBe(405);
    expect((await anon(env, "GET", `/v1/avatars/prj_${"0".repeat(32)}.png`)).status).toBe(404);
    db.prepare("UPDATE projects_projects SET status = 'archived' WHERE id = ?").run(PRJ);
    expect((await anon(env, "GET", `/v1/avatars/${prj}.png`)).status).toBe(404);
    // Nothing else becomes public.
    expect((await anon(env, "GET", `${base}/bot`)).status).toBe(401);
  });
});

describe("uploading an avatar (AD-48)", () => {
  it("stores a PNG, points the profile at its public URL, and serves it", async () => {
    const { env, db } = setup();
    const bytes = await png();
    const r = await send(env, "PUT", `${base}/bot/avatar`, bytes, { "content-type": "image/png" });
    expect(r.status).toBe(200);
    const profile = ((await r.json()) as any).data;
    expect(profile.avatarUrl).toMatch(new RegExp(`^${ORIGIN}/v1/avatars/${prj}\\.png\\?v=[a-f0-9]{12}$`));
    const v = new URL(profile.avatarUrl).searchParams.get("v");
    const served = await anon(env, "GET", `/v1/avatars/${prj}.png?v=${v}`);
    expect(served.headers.get("content-type")).toBe("image/png");
    expect(served.headers.get("cache-control")).toContain("immutable");
    expect([...new Uint8Array(await served.arrayBuffer())]).toEqual([...bytes]);
    const audited = db.prepare("SELECT COUNT(*) AS n FROM events_event_log WHERE type = 'bot.avatar.uploaded'").get() as { n: number };
    expect(audited.n).toBe(1);
  });

  it("serves an uploaded JPEG as a JPEG", async () => {
    const { env } = setup();
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70]);
    expect((await send(env, "PUT", `${base}/bot/avatar`, jpeg, { "content-type": "image/jpeg" })).status).toBe(200);
    expect((await anon(env, "GET", `/v1/avatars/${prj}.png`)).headers.get("content-type")).toBe("image/jpeg");
  });

  it("refuses a wrong type, bytes that are not what they claim, and more than 256 KB", async () => {
    const { env } = setup();
    const svg = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>");
    expect((await send(env, "PUT", `${base}/bot/avatar`, svg, { "content-type": "image/svg+xml" })).status).toBe(422);
    expect((await send(env, "PUT", `${base}/bot/avatar`, svg, { "content-type": "image/png" })).status).toBe(422);
    const big = new Uint8Array(256 * 1024 + 1);
    big.set(await png());
    expect((await send(env, "PUT", `${base}/bot/avatar`, big, { "content-type": "image/png" })).status).toBe(413);
    // Still the generated one.
    const r = await anon(env, "GET", `/v1/avatars/${prj}.png`);
    expect(decode(new Uint8Array(await r.arrayBuffer())).width).toBe(128);
  });

  it("is authorized like the profile update", async () => {
    const { env } = setup({ allow: false });
    expect((await send(env, "PUT", `${base}/bot/avatar`, await png(), { "content-type": "image/png" })).status).toBe(404);
    expect((await send(env, "DELETE", `${base}/bot/avatar`)).status).toBe(404);
    expect((await route(new Request(`https://bots.internal${base}/bot/avatar`, { method: "DELETE" }), env)).status).toBe(401);
  });

  it("resets to the generated avatar on DELETE", async () => {
    const { env, db } = setup();
    await send(env, "PUT", `${base}/bot/avatar`, await png(), { "content-type": "image/png" });
    const r = await send(env, "DELETE", `${base}/bot/avatar`);
    expect(r.status).toBe(200);
    expect(((await r.json()) as any).data.avatarUrl).toBeNull();
    const served = await anon(env, "GET", `/v1/avatars/${prj}.png`);
    expect(decode(new Uint8Array(await served.arrayBuffer())).width).toBe(128);
    const audited = db.prepare("SELECT COUNT(*) AS n FROM events_event_log WHERE type = 'bot.avatar.reset'").get() as { n: number };
    expect(audited.n).toBe(1);
  });

  it("drops the upload when the profile is pointed elsewhere, and keeps it when the profile keeps it", async () => {
    const { env, db } = setup();
    const up = ((await (await send(env, "PUT", `${base}/bot/avatar`, await png(), { "content-type": "image/png" })).json()) as any).data;
    const json = { "content-type": "application/json" };
    await send(env, "PUT", `${base}/bot`, JSON.stringify({ displayName: "Ops", avatarUrl: up.avatarUrl }), json);
    expect((db.prepare("SELECT COUNT(*) AS n FROM agent_avatars").get() as { n: number }).n).toBe(1);
    await send(env, "PUT", `${base}/bot`, JSON.stringify({ displayName: "Ops", avatarUrl: "https://example.com/a.png" }), json);
    expect((db.prepare("SELECT COUNT(*) AS n FROM agent_avatars").get() as { n: number }).n).toBe(0);
  });
});
