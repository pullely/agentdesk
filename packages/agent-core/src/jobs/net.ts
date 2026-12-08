import { checkRemoteUrl } from "../ssrf";

// agentdesk-agent-jobs JB-2: the HTTP action's SSRF guard (design §3.1). The
// hostname is resolved before connecting; if any address it resolves to is
// private, loopback, link-local, CGNAT, multicast, reserved or a cloud
// metadata address (IPv4 or IPv6), the call is refused. Workers cannot reach
// private networks anyway: this is defence in depth.

function v4Octets(ip: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const o = m.slice(1).map(Number);
  return o.every((n) => n <= 255) ? o : null;
}

/** Why an IPv4 address is refused, or null. */
export function blockedV4(ip: string): string | null {
  const o = v4Octets(ip);
  if (!o) return "not an IPv4 address";
  const [a, b, c] = o as [number, number, number, number];
  if (a === 0) return "unspecified";
  if (a === 10) return "private";
  if (a === 127) return "loopback";
  if (a === 100 && b >= 64 && b <= 127) return "CGNAT";
  if (a === 169 && b === 254) return "link-local or metadata";
  if (a === 172 && b >= 16 && b <= 31) return "private";
  if (a === 192 && b === 168) return "private";
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return "reserved";
  if (a === 198 && (b === 18 || b === 19)) return "reserved";
  if (a === 198 && b === 51 && c === 100) return "reserved";
  if (a === 203 && b === 0 && c === 113) return "reserved";
  if (a >= 224 && a <= 239) return "multicast";
  if (a >= 240) return "reserved";
  return null;
}

/** An IPv6 address as 8 16-bit groups, or null. Accepts an embedded IPv4 tail. */
export function parseV6(raw: string): number[] | null {
  let ip = raw.toLowerCase().replace(/^\[|\]$/g, "");
  const zone = ip.indexOf("%");
  if (zone >= 0) ip = ip.slice(0, zone);
  if (!ip.includes(":")) return null;
  let tail: number[] = [];
  const lastColon = ip.lastIndexOf(":");
  const last = ip.slice(lastColon + 1);
  if (last.includes(".")) {
    const o = v4Octets(last);
    if (!o) return null;
    tail = [(o[0]! << 8) | o[1]!, (o[2]! << 8) | o[3]!];
    ip = ip.slice(0, lastColon + 1) + "0:0";
  }
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const parse = (s: string) => (s === "" ? [] : s.split(":"));
  const head = parse(halves[0]!);
  const rest = halves.length === 2 ? parse(halves[1]!) : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 2 ? fill < 1 : fill !== 0) return null;
  const groups = [...head, ...Array(halves.length === 2 ? fill : 0).fill("0"), ...rest];
  const out: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    out.push(parseInt(g, 16));
  }
  if (tail.length) {
    out[6] = tail[0]!;
    out[7] = tail[1]!;
  }
  return out.length === 8 ? out : null;
}

function embeddedV4(hi: number, lo: number): string {
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

/** Why an IPv6 address is refused, or null. */
export function blockedV6(ip: string): string | null {
  const g = parseV6(ip);
  if (!g) return "not an IPv6 address";
  const [a, b] = g as [number, number, ...number[]];
  const zeroTo = (n: number) => g.slice(0, n).every((x) => x === 0);
  if (zeroTo(8)) return "unspecified";
  if (zeroTo(7) && g[7] === 1) return "loopback";
  // ::ffff:a.b.c.d (mapped) and ::a.b.c.d (compatible): judge the IPv4 address.
  if (zeroTo(5) && g[5] === 0xffff) return blockedV4(embeddedV4(g[6]!, g[7]!)) ?? null;
  if (zeroTo(6)) return blockedV4(embeddedV4(g[6]!, g[7]!)) ?? "reserved";
  // 64:ff9b::/96 NAT64 carries an IPv4 address.
  if (a === 0x64 && b === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return blockedV4(embeddedV4(g[6]!, g[7]!));
  // 2002::/16 6to4 carries one in groups 1–2.
  if (a === 0x2002) return blockedV4(embeddedV4(g[1]!, g[2]!));
  if ((a & 0xfe00) === 0xfc00) return "unique-local or metadata"; // fc00::/7, incl. fd00:ec2::254
  if ((a & 0xffc0) === 0xfe80) return "link-local";
  if ((a & 0xffc0) === 0xfec0) return "site-local";
  if ((a & 0xff00) === 0xff00) return "multicast";
  if (a === 0x2001 && b === 0x0db8) return "documentation";
  if (a === 0x0100 && g.slice(1, 4).every((x) => x === 0)) return "discard";
  return null;
}

/** Why an address (v4 or v6) is refused, or null. */
export function blockedAddress(ip: string): string | null {
  return ip.includes(":") ? blockedV6(ip) : blockedV4(ip);
}

export type HostCheck = { ok: true } | { ok: false; reason: string };

/**
 * The resolved-address check: every address must be public. An empty list
 * is refused (the name did not resolve).
 */
export function checkResolved(host: string, addresses: readonly string[]): HostCheck {
  if (!addresses.length) return { ok: false, reason: `${host} did not resolve` };
  for (const a of addresses) {
    const why = blockedAddress(a);
    if (why) return { ok: false, reason: `${host} resolves to a ${why} address (${a}); it cannot be called` };
  }
  return { ok: true };
}

/** An org's host allow-list: exact hosts, or "*.example.com" for subdomains. */
export function hostAllowed(host: string, allowList: readonly string[] | null | undefined): boolean {
  if (!allowList || allowList.length === 0) return true;
  const h = host.toLowerCase();
  return allowList.some((raw) => {
    const e = raw.toLowerCase().trim();
    if (e.startsWith("*.")) return h.endsWith(e.slice(1)) && h.length > e.length - 1;
    return h === e;
  });
}

/**
 * The static URL check (scheme, credentials, IP literals, internal names),
 * then the address check for an IP literal host.
 */
export function checkJobUrl(raw: string): { ok: true; url: URL } | { ok: false; reason: string } {
  const c = checkRemoteUrl(raw);
  if (!c.ok) return c;
  const host = c.url.hostname.replace(/^\[|\]$/g, "");
  if (/^[\d.]+$/.test(host) || host.includes(":")) {
    const why = blockedAddress(host);
    if (why) return { ok: false, reason: `private and reserved addresses are not allowed (${why})` };
  }
  if (c.url.port && c.url.port !== "443") return { ok: false, reason: "only the default https port is allowed" };
  return c;
}

export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Resolve a hostname's A and AAAA records over DNS-over-HTTPS. An IP literal
 * resolves to itself.
 */
export async function resolveHost(host: string, fetcher: Fetcher, endpoint = "https://cloudflare-dns.com/dns-query"): Promise<string[]> {
  const h = host.replace(/^\[|\]$/g, "");
  if (/^[\d.]+$/.test(h) || h.includes(":")) return [h];
  const out: string[] = [];
  for (const type of ["A", "AAAA"] as const) {
    const res = await fetcher(`${endpoint}?name=${encodeURIComponent(h)}&type=${type}`, {
      headers: { accept: "application/dns-json" },
    });
    if (!res.ok) throw new Error(`DNS lookup for ${h} failed (${res.status})`);
    const body = (await res.json()) as { Answer?: Array<{ type: number; data: string }> };
    for (const a of body.Answer ?? []) {
      if ((type === "A" && a.type === 1) || (type === "AAAA" && a.type === 28)) out.push(a.data);
    }
  }
  return out;
}
