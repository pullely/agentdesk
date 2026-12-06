import { AVATAR_FOREGROUND, AVATAR_SIZE, BOT_FIGURE, avatarColor, type AvatarShape } from "@saas/contracts/avatar";

// AD-48: the generated avatar as a PNG. The figure (@saas/contracts/avatar)
// is drawn with signed distances — one evaluation per shape per pixel, the
// edge anti-aliased by its distance — into an RGB raster, then encoded as a
// PNG whose IDAT is zlib from CompressionStream("deflate"). No dependency.

type Rgb = [number, number, number];
export type Bytes = Uint8Array<ArrayBuffer>;

const rgb = (hex: string): Rgb => [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];

/** Signed distance from (x, y) to the shape's edge, in grid units: negative inside. */
function distance(s: AvatarShape, x: number, y: number): number {
  if (s.kind === "circle") return Math.hypot(x - s.cx, y - s.cy) - s.r;
  const qx = Math.abs(x - (s.x + s.w / 2)) - s.w / 2 + s.r;
  const qy = Math.abs(y - (s.y + s.h / 2)) - s.h / 2 + s.r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - s.r;
}

/** The avatar for a seed as RGB bytes, `size`×`size`, row by row. */
export function rasterizeAvatar(seed: string, size = AVATAR_SIZE): Bytes {
  const bg = rgb(avatarColor(seed));
  const fg = rgb(AVATAR_FOREGROUND);
  const px = AVATAR_SIZE / size;
  const out = new Uint8Array(size * size * 3);
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      const x = (i + 0.5) * px;
      const y = (j + 0.5) * px;
      let r = bg[0];
      let g = bg[1];
      let b = bg[2];
      for (const s of BOT_FIGURE) {
        const a = Math.min(1, Math.max(0, 0.5 - distance(s, x, y) / px)) * (s.opacity ?? 1);
        if (a === 0) continue;
        const c = s.fill === "fg" ? fg : bg;
        r += (c[0] - r) * a;
        g += (c[1] - g) * a;
        b += (c[2] - b) * a;
      }
      const o = (j * size + i) * 3;
      out[o] = Math.round(r);
      out[o + 1] = Math.round(g);
      out[o + 2] = Math.round(b);
    }
  }
  return out;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function zlib(data: Bytes): Promise<Bytes> {
  const stream = new Blob([data]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function chunk(type: string, data: Bytes): Bytes {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

export const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** An 8-bit RGB PNG of `rgbBytes` (width × height × 3), every row filter 0. */
export async function encodePng(width: number, height: number, rgbBytes: Uint8Array): Promise<Bytes> {
  if (rgbBytes.length !== width * height * 3) throw new Error("encodePng: wrong number of bytes");
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: RGB
  // compression, filter, interlace: 0
  const stride = width * 3;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) raw.set(rgbBytes.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  const parts = [PNG_SIGNATURE, chunk("IHDR", ihdr), chunk("IDAT", await zlib(raw)), chunk("IEND", new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

// One PNG per background colour, kept for the isolate's life: the figure is
// the same for every agent, only the colour differs.
const cache = new Map<string, Promise<Bytes>>();

/** The generated avatar PNG for a seed (the agent's public project id). */
export function generatedAvatarPng(seed: string): Promise<Bytes> {
  const key = avatarColor(seed);
  let png = cache.get(key);
  if (!png) {
    png = encodePng(AVATAR_SIZE, AVATAR_SIZE, rasterizeAvatar(seed));
    png.catch(() => cache.delete(key));
    cache.set(key, png);
  }
  return png;
}
