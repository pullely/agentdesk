import {
  AVATAR_COLORS,
  AVATAR_MAX_BYTES,
  avatarColor,
  avatarPath,
  checkAvatarUpload,
  effectiveAvatarUrl,
  generatedAvatarUrl,
  isUploadedAvatarUrl,
  sniffAvatarType,
} from "@saas/contracts/avatar";

// AD-48: the agent avatar's shared pieces.

const PRJ = "prj_44fb712a5d71465b9be219f821368845";

const luminance = (hex: string) => {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
};

const ascii = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16]);
const GIF = ascii("GIF89a\x01\x00");
const WEBP = new Uint8Array([...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEBPVP8 ")]);

describe("avatar colour (AD-48)", () => {
  it("is stable for a seed and always from the palette", () => {
    expect(avatarColor(PRJ)).toBe(avatarColor(PRJ));
    for (let i = 0; i < 200; i++) expect(AVATAR_COLORS).toContain(avatarColor(`prj_${i.toString(16).padStart(32, "0")}`));
  });

  it("spreads agents over the palette", () => {
    const seen = new Set<string>();
    let x = 12345;
    const next = () => (x = (x * 1103515245 + 12345) >>> 0).toString(16).padStart(8, "0");
    for (let i = 0; i < 200; i++) seen.add(avatarColor(`prj_${next()}${next()}${next()}${next()}`));
    expect(seen.size).toBeGreaterThanOrEqual(AVATAR_COLORS.length - 1);
  });

  it("keeps every colour at least 4.5:1 against the white figure", () => {
    for (const c of AVATAR_COLORS) expect(1.05 / (luminance(c) + 0.05)).toBeGreaterThanOrEqual(4.5);
  });
});

describe("avatar URLs (AD-48)", () => {
  it("falls back to the generated PNG on the API origin when no avatar is set", () => {
    expect(avatarPath(PRJ)).toBe(`/v1/avatars/${PRJ}.png`);
    expect(generatedAvatarUrl("https://api.test/", PRJ)).toBe(`https://api.test/v1/avatars/${PRJ}.png?v=g1`);
    expect(effectiveAvatarUrl(null, "https://api.test", PRJ)).toBe(`https://api.test/v1/avatars/${PRJ}.png?v=g1`);
    expect(effectiveAvatarUrl("https://example.com/a.png", "https://api.test", PRJ)).toBe("https://example.com/a.png");
    expect(effectiveAvatarUrl(null, undefined, PRJ)).toBeNull();
  });

  it("knows an uploaded avatar's URL from a pasted one", () => {
    expect(isUploadedAvatarUrl(`https://api.test/v1/avatars/${PRJ}.png?v=abc`, PRJ)).toBe(true);
    expect(isUploadedAvatarUrl(`https://api.test/v1/avatars/prj_${"0".repeat(32)}.png?v=abc`, PRJ)).toBe(false);
    expect(isUploadedAvatarUrl("https://example.com/a.png", PRJ)).toBe(false);
    expect(isUploadedAvatarUrl("not a url", PRJ)).toBe(false);
    expect(isUploadedAvatarUrl(null, PRJ)).toBe(false);
  });
});

describe("avatar upload checks (AD-48)", () => {
  it("tells the four image types by their magic bytes", () => {
    expect(sniffAvatarType(PNG)).toBe("image/png");
    expect(sniffAvatarType(JPEG)).toBe("image/jpeg");
    expect(sniffAvatarType(GIF)).toBe("image/gif");
    expect(sniffAvatarType(WEBP)).toBe("image/webp");
    expect(sniffAvatarType(ascii("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toBeNull();
  });

  it("accepts a declared type that matches the bytes", () => {
    expect(checkAvatarUpload("image/png", PNG)).toEqual({ ok: true, contentType: "image/png" });
    expect(checkAvatarUpload("image/jpeg; charset=binary", JPEG)).toEqual({ ok: true, contentType: "image/jpeg" });
  });

  it("refuses other types, mismatched bytes, empty and oversized bodies", () => {
    expect(checkAvatarUpload("image/svg+xml", PNG).ok).toBe(false);
    expect(checkAvatarUpload(null, PNG).ok).toBe(false);
    expect(checkAvatarUpload("image/png", JPEG)).toEqual({ ok: false, reason: "the bytes are image/jpeg, not image/png" });
    expect(checkAvatarUpload("image/gif", ascii("<html>")).ok).toBe(false);
    expect(checkAvatarUpload("image/png", new Uint8Array(0)).ok).toBe(false);
    const big = new Uint8Array(AVATAR_MAX_BYTES + 1);
    big.set(PNG);
    expect(checkAvatarUpload("image/png", big)).toEqual({ ok: false, reason: "at most 256 KB" });
  });
});
