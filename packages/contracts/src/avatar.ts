// agentdesk AD-48: an agent's avatar. An agent with no uploaded or URL avatar
// gets a generated one — a friendly bot figure on a colour picked from its
// project id — served as a PNG at a public path (Slack's icon_url fetches it
// without a session, and does not take SVG). The figure is described once
// here, as shapes on a 128×128 grid: bots-worker rasterizes it, the console
// draws it as SVG, so both show the same thing.

/** Background colours for the generated avatar. Each is at least 4.5:1 against the white figure (CR-2). */
export const AVATAR_COLORS = [
  "#B34E00",
  "#1E7E34",
  "#6E44C8",
  "#0051C3",
  "#9A3B00",
  "#00708A",
  "#B3261E",
  "#A3367A",
  "#4B5BD6",
  "#00796B",
] as const;

/** The figure's colour. */
export const AVATAR_FOREGROUND = "#FFFFFF";

/** A stable colour for a seed (the agent's public project id): looks random, never changes. */
export function avatarColor(seed: string): string {
  let h = 0;
  for (const c of seed) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length]!;
}

export const AVATAR_SIZE = 128;

export type AvatarShape =
  | { kind: "circle"; cx: number; cy: number; r: number; fill: "fg" | "bg"; opacity?: number }
  | { kind: "rect"; x: number; y: number; w: number; h: number; r: number; fill: "fg" | "bg"; opacity?: number };

/** The bot, painted in order on the background: antenna, ears, head, eyes, mouth, shoulders. */
export const BOT_FIGURE: readonly AvatarShape[] = [
  { kind: "circle", cx: 64, cy: 21, r: 7, fill: "fg" },
  { kind: "rect", x: 61, y: 24, w: 6, h: 16, r: 0, fill: "fg" },
  { kind: "rect", x: 21, y: 56, w: 12, h: 24, r: 5, fill: "fg", opacity: 0.85 },
  { kind: "rect", x: 95, y: 56, w: 12, h: 24, r: 5, fill: "fg", opacity: 0.85 },
  { kind: "rect", x: 29, y: 37, w: 70, h: 60, r: 17, fill: "fg" },
  { kind: "circle", cx: 50, cy: 63, r: 8, fill: "bg" },
  { kind: "circle", cx: 78, cy: 63, r: 8, fill: "bg" },
  { kind: "rect", x: 49, y: 79, w: 30, h: 7, r: 3.5, fill: "bg" },
  { kind: "rect", x: 37, y: 103, w: 54, h: 40, r: 15, fill: "fg", opacity: 0.85 },
];

/** Bumped when the figure changes, so caches of the old PNG are not served. */
export const GENERATED_AVATAR_REVISION = "g1";

/** The public path of an agent's avatar (generated, or its upload): `/v1/avatars/prj_….png`. */
export function avatarPath(projectPublicId: string): string {
  return `/v1/avatars/${projectPublicId}.png`;
}

/** The generated avatar's public URL on the API's origin. */
export function generatedAvatarUrl(apiOrigin: string, projectPublicId: string): string {
  return `${apiOrigin.replace(/\/+$/, "")}${avatarPath(projectPublicId)}?v=${GENERATED_AVATAR_REVISION}`;
}

/** What to post as the agent's icon: its own avatar, else the generated one (when the API's origin is known). */
export function effectiveAvatarUrl(avatarUrl: string | null | undefined, apiOrigin: string | null | undefined, projectPublicId: string): string | null {
  if (avatarUrl) return avatarUrl;
  return apiOrigin ? generatedAvatarUrl(apiOrigin, projectPublicId) : null;
}

/** True when an avatar URL is this agent's uploaded image on the public avatar path. */
export function isUploadedAvatarUrl(avatarUrl: string | null | undefined, projectPublicId: string): boolean {
  if (!avatarUrl) return false;
  const m = /^https?:\/\/[^/?#]+(\/[^?#]*)/.exec(avatarUrl);
  return m?.[1] === avatarPath(projectPublicId);
}

// ── uploads ────────────────────────────────────────────────

export const AVATAR_MAX_BYTES = 256 * 1024;
export const AVATAR_CONTENT_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
export type AvatarContentType = (typeof AVATAR_CONTENT_TYPES)[number];

/** The image type the bytes really are (by magic bytes), or null when they are none of the four. */
export function sniffAvatarType(bytes: Uint8Array): AvatarContentType | null {
  const at = (i: number, ...sig: number[]) => sig.every((b, k) => bytes[i + k] === b);
  if (bytes.length >= 8 && at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (bytes.length >= 3 && at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (bytes.length >= 6 && (at(0, 0x47, 0x49, 0x46, 0x38, 0x37, 0x61) || at(0, 0x47, 0x49, 0x46, 0x38, 0x39, 0x61))) return "image/gif";
  if (bytes.length >= 12 && at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  return null;
}

export type AvatarCheck = { ok: true; contentType: AvatarContentType } | { ok: false; reason: string };

/** Checks an upload: declared type is one of the four, the bytes are that type, and it is at most 256 KB. */
export function checkAvatarUpload(declaredType: string | null | undefined, bytes: Uint8Array): AvatarCheck {
  const declared = (declaredType ?? "").split(";")[0]!.trim().toLowerCase();
  if (!(AVATAR_CONTENT_TYPES as readonly string[]).includes(declared)) return { ok: false, reason: "a PNG, JPEG, WebP or GIF image" };
  if (bytes.length === 0) return { ok: false, reason: "an image (the body was empty)" };
  if (bytes.length > AVATAR_MAX_BYTES) return { ok: false, reason: "at most 256 KB" };
  const actual = sniffAvatarType(bytes);
  if (actual !== declared) return { ok: false, reason: actual ? `the bytes are ${actual}, not ${declared}` : "the bytes are not a PNG, JPEG, WebP or GIF image" };
  return { ok: true, contentType: actual };
}
