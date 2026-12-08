// agentdesk-agent-jobs JB-2: wall-clock time in an IANA zone (design §2.1),
// with Intl only, so it runs the same on Workers and in Node.

const MINUTE = 60_000;
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      weekday: "short",
    });
    formatters.set(tz, f);
  }
  return f;
}

/** True when the runtime knows the IANA zone. */
export function isValidTimeZone(tz: unknown): tz is string {
  if (typeof tz !== "string" || tz.length === 0 || tz.length > 64) return false;
  try {
    formatter(tz);
    return true;
  } catch {
    return false;
  }
}

export interface LocalParts {
  year: number;
  month: number; // 1–12
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** 0 = Sunday … 6 = Saturday */
  weekday: number;
}

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** The wall clock in `tz` at the UTC instant `ms`. */
export function localParts(ms: number, tz: string): LocalParts {
  const out: Record<string, string> = {};
  for (const p of formatter(tz).formatToParts(new Date(ms))) out[p.type] = p.value;
  return {
    year: Number(out.year),
    month: Number(out.month),
    day: Number(out.day),
    hour: Number(out.hour) % 24,
    minute: Number(out.minute),
    second: Number(out.second),
    weekday: WEEKDAYS[out.weekday ?? "Sun"] ?? 0,
  };
}

/** The zone's offset from UTC at `ms`, in milliseconds (IST = +19800000). */
export function offsetAt(ms: number, tz: string): number {
  const p = localParts(ms, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/**
 * The UTC instant of a wall-clock minute in `tz`, with the DST rules of
 * design §2.1: a time that happens twice (fall back) maps to its first
 * occurrence; a time that does not exist (spring forward) maps to the first
 * valid instant after it, which is the moment of the change.
 */
export function zonedToUtc(year: number, month: number, day: number, hour: number, minute: number, tz: string): number {
  const local = Date.UTC(year, month - 1, day, hour, minute);
  const before = offsetAt(local - 36 * 60 * MINUTE, tz);
  const after = offsetAt(local + 36 * 60 * MINUTE, tz);
  const candidates = [...new Set([before, after])].map((o) => local - o).sort((a, b) => a - b);
  for (const t of candidates) {
    if (offsetAt(t, tz) === local - t) return t;
  }
  // A gap: the wall clock jumps over `local`. The change happens between the
  // instant the old offset would give and the one the new offset would give.
  let lo = Math.min(local - before, local - after);
  let hi = Math.max(local - before, local - after);
  const target = after;
  // Find the first minute whose offset is already the new one.
  lo = Math.floor(lo / MINUTE);
  hi = Math.ceil(hi / MINUTE);
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (offsetAt(mid * MINUTE, tz) === target) hi = mid;
    else lo = mid + 1;
  }
  return lo * MINUTE;
}

/** "YYYY-MM-DD HH:mm" in `tz`. */
export function formatLocal(ms: number, tz: string): string {
  const p = localParts(ms, tz);
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`;
}

/** "YYYY-MM-DD" in `tz`. */
export function localDate(ms: number, tz: string): string {
  const p = localParts(ms, tz);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

export function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}
