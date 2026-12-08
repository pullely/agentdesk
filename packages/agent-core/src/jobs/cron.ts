import { localParts, zonedToUtc } from "./tz";

// agentdesk-agent-jobs JB-2: 5-field cron (minute hour day-of-month month
// day-of-week) with the @hourly, @daily, @weekly and @monthly aliases,
// evaluated in an IANA zone (design §2.1).

export class CronError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CronError";
  }
}

export interface Cron {
  expr: string;
  minutes: number[];
  hours: number[];
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  /** day-of-month was "*" */
  anyDay: boolean;
  /** day-of-week was "*" */
  anyWeekday: boolean;
}

const ALIASES: Record<string, string> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
};

const MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

interface FieldSpec {
  name: string;
  min: number;
  max: number;
  names?: string[];
  namesBase?: number;
}

const FIELDS: FieldSpec[] = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12, names: MONTH_NAMES, namesBase: 1 },
  { name: "day of week", min: 0, max: 7, names: DAY_NAMES, namesBase: 0 },
];

function value(raw: string, f: FieldSpec): number {
  if (f.names) {
    const i = f.names.indexOf(raw.toLowerCase());
    if (i >= 0) return i + (f.namesBase ?? 0);
  }
  if (!/^\d{1,2}$/.test(raw)) throw new CronError(`"${raw}" is not a valid ${f.name}.`);
  const n = Number(raw);
  if (n < f.min || n > f.max) throw new CronError(`The ${f.name} must be ${f.min}–${f.max}; got ${n}.`);
  return n;
}

function field(raw: string, f: FieldSpec): { values: Set<number>; star: boolean } {
  const values = new Set<number>();
  let star = false;
  for (const part of raw.split(",")) {
    if (part === "") throw new CronError(`The ${f.name} field has an empty list item.`);
    const [range, stepRaw, extra] = part.split("/");
    if (extra !== undefined) throw new CronError(`"${part}" has more than one step.`);
    let step = 1;
    if (stepRaw !== undefined) {
      if (!/^\d{1,2}$/.test(stepRaw) || Number(stepRaw) === 0) throw new CronError(`"/${stepRaw}" is not a valid step.`);
      step = Number(stepRaw);
    }
    let lo: number;
    let hi: number;
    if (range === "*") {
      lo = f.min;
      hi = f.name === "day of week" ? 6 : f.max;
      if (stepRaw === undefined) star = true;
    } else if (range !== undefined && range.includes("-")) {
      const [a, b, c] = range.split("-");
      if (a === undefined || b === undefined || c !== undefined) throw new CronError(`"${range}" is not a valid range.`);
      lo = value(a, f);
      hi = value(b, f);
      if (hi < lo) throw new CronError(`The range "${range}" runs backwards.`);
    } else {
      lo = value(range ?? "", f);
      hi = stepRaw === undefined ? lo : f.name === "day of week" ? 6 : f.max;
    }
    for (let v = lo; v <= hi; v += step) values.add(f.name === "day of week" && v === 7 ? 0 : v);
  }
  return { values, star };
}

/** Parse a 5-field expression or an alias; throws CronError with the reason. */
export function parseCron(expr: string): Cron {
  if (typeof expr !== "string") throw new CronError("A cron expression is a string.");
  const trimmed = expr.trim().replace(/\s+/g, " ");
  const expanded = ALIASES[trimmed.toLowerCase()] ?? trimmed;
  if (expanded.startsWith("@")) throw new CronError(`Unknown alias "${trimmed}"; use @hourly, @daily, @weekly or @monthly.`);
  const parts = expanded.split(" ");
  if (parts.length !== 5) throw new CronError(`A cron expression has 5 fields (minute hour day month weekday); got ${parts.length}.`);
  const [mi, h, d, mo, wd] = parts.map((p, i) => field(p, FIELDS[i]!)) as [
    ReturnType<typeof field>,
    ReturnType<typeof field>,
    ReturnType<typeof field>,
    ReturnType<typeof field>,
    ReturnType<typeof field>,
  ];
  return {
    expr: trimmed,
    minutes: [...mi.values].sort((a, b) => a - b),
    hours: [...h.values].sort((a, b) => a - b),
    days: d.values,
    months: mo.values,
    weekdays: wd.values,
    anyDay: d.star,
    anyWeekday: wd.star,
  };
}

function dayMatches(c: Cron, day: number, month: number, weekday: number): boolean {
  if (!c.months.has(month)) return false;
  // Standard cron: when both day fields are restricted, either may match.
  if (c.anyDay && c.anyWeekday) return true;
  if (c.anyDay) return c.weekdays.has(weekday);
  if (c.anyWeekday) return c.days.has(day);
  return c.days.has(day) || c.weekdays.has(weekday);
}

const DAY_MS = 86_400_000;
/** How far ahead to look: covers Feb 29 and rare weekday/day combinations. */
const MAX_DAYS = 366 * 8 + 2;

/**
 * The next `count` fire instants (UTC ms, on minute boundaries) strictly
 * after `after`, in `tz`. A nonexistent local time fires once at the change;
 * a repeated one fires on its first occurrence only.
 */
export function nextTimes(cron: Cron | string, tz: string, after: number, count = 5): number[] {
  const c = typeof cron === "string" ? parseCron(cron) : cron;
  const out: number[] = [];
  const seen = new Set<number>();
  const start = localParts(after, tz);
  // Walk local calendar days; Date.UTC normalises day overflow.
  const startDay = Date.UTC(start.year, start.month - 1, start.day);
  for (let i = 0; i < MAX_DAYS && out.length < count; i++) {
    const d = new Date(startDay + i * DAY_MS);
    const year = d.getUTCFullYear();
    const month = d.getUTCMonth() + 1;
    const day = d.getUTCDate();
    if (!dayMatches(c, day, month, d.getUTCDay())) continue;
    // Wall-clock order maps to non-decreasing instants under the DST rules,
    // so the day can stop as soon as enough are found. On the first day,
    // skip times well before `after` (offsets move by at most a few hours).
    const floor = i === 0 ? start.hour * 60 + start.minute - 240 : -1;
    day: for (const hour of c.hours) {
      for (const minute of c.minutes) {
        if (hour * 60 + minute < floor) continue;
        const t = zonedToUtc(year, month, day, hour, minute, tz);
        if (t > after && !seen.has(t)) {
          seen.add(t);
          out.push(t);
          if (out.length >= count) break day;
        }
      }
    }
  }
  out.sort((a, b) => a - b);
  return out;
}

/** The first fire strictly after `after`, or null if none in 8 years. */
export function nextTime(cron: Cron | string, tz: string, after: number): number | null {
  return nextTimes(cron, tz, after, 1)[0] ?? null;
}

/**
 * The smallest gap in minutes between consecutive fires of several
 * expressions together (fires in the same minute count once), sampled over
 * the next `sample` fires. Infinity when there are fewer than two.
 */
export function minGapMinutes(exprs: Array<Cron | string>, tz: string, from: number, sample = 500): number {
  const all = new Set<number>();
  for (const e of exprs) for (const t of nextTimes(e, tz, from, sample)) all.add(t);
  const sorted = [...all].sort((a, b) => a - b).slice(0, sample);
  let gap = Infinity;
  for (let i = 1; i < sorted.length; i++) gap = Math.min(gap, (sorted[i]! - sorted[i - 1]!) / 60_000);
  return gap;
}
