// Questions with buttons in Slack (AD-42, design §7c): the blocks a prompt is
// posted with, the blocks it is replaced with once answered, the value a
// button carries (the prompt id and the option's index — nothing else), and
// the turn text an agent receives for a click.

export const PROMPT_ACTION_ID = "agentdesk_prompt";
export const PROMPT_MIN_OPTIONS = 2;
export const PROMPT_MAX_OPTIONS = 5;
/** Default and longest life of a prompt. */
export const PROMPT_DEFAULT_MINUTES = 24 * 60;
export const PROMPT_MAX_MINUTES = 7 * 24 * 60;

export interface PromptOptionInput {
  label: string;
  value?: string;
  style?: "primary" | "danger";
}

export class PromptInputError extends Error {}

/** 2–5 options with a label (Slack's button limit: 75 characters) and a value. */
export function normalizeOptions(raw: unknown): { label: string; value: string; style?: "primary" | "danger" }[] {
  if (!Array.isArray(raw) || raw.length < PROMPT_MIN_OPTIONS || raw.length > PROMPT_MAX_OPTIONS) throw new PromptInputError(`give ${PROMPT_MIN_OPTIONS}–${PROMPT_MAX_OPTIONS} options`);
  const seen = new Set<string>();
  return raw.map((o: any, i) => {
    const label = typeof o === "string" ? o : o?.label;
    if (typeof label !== "string" || !label.trim()) throw new PromptInputError(`option ${i + 1} needs a label`);
    if (label.length > 75) throw new PromptInputError(`option ${i + 1}'s label is longer than 75 characters`);
    const value = typeof o === "object" && typeof o?.value === "string" && o.value ? o.value.slice(0, 100) : label.trim();
    if (seen.has(value)) throw new PromptInputError(`two options have the value "${value}"`);
    seen.add(value);
    const style = typeof o === "object" && (o?.style === "primary" || o?.style === "danger") ? (o.style as "primary" | "danger") : undefined;
    return { label: label.trim(), value, ...(style ? { style } : {}) };
  });
}

/** Expiry from minutes (default a day, at most a week). */
export function promptExpiry(minutes: unknown, nowMs = Date.now()): string {
  const m = typeof minutes === "number" && Number.isFinite(minutes) ? Math.min(Math.max(Math.round(minutes), 1), PROMPT_MAX_MINUTES) : PROMPT_DEFAULT_MINUTES;
  return new Date(nowMs + m * 60_000).toISOString();
}

/** Slack user ids allowed to answer (empty: anyone in the channel). */
export function normalizeOnly(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  const ids = list.map((u) => String(u).replace(/^<@|>$/g, "").trim()).filter((u) => /^[UW][A-Z0-9]{2,}$/.test(u));
  return [...new Set(ids)].slice(0, 20);
}

export const promptButtonValue = (promptId: string, index: number) => JSON.stringify({ p: promptId, i: index });

export function parsePromptValue(value: string): { promptId: string; index: number } | null {
  try {
    const v = JSON.parse(value) as { p?: unknown; i?: unknown };
    if (typeof v.p !== "string" || !/^[0-9a-f-]{36}$/.test(v.p) || typeof v.i !== "number" || !Number.isInteger(v.i) || v.i < 0 || v.i >= PROMPT_MAX_OPTIONS) return null;
    return { promptId: v.p, index: v.i };
  } catch {
    return null;
  }
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function promptBlocks(p: { id: string; question: string; options: { label: string; style?: "primary" | "danger" }[]; allowedUsers?: string[] }): unknown[] {
  const who = p.allowedUsers?.length ? `Only ${p.allowedUsers.map((u) => `<@${u}>`).join(", ")} can answer` : null;
  return [
    { type: "section", text: { type: "mrkdwn", text: clip(p.question, 2900) } },
    ...(who ? [{ type: "context", elements: [{ type: "mrkdwn", text: who }] }] : []),
    {
      type: "actions",
      block_id: `agentdesk_prompt_${p.id.slice(0, 8)}`,
      elements: p.options.map((o, i) => ({
        type: "button",
        action_id: `${PROMPT_ACTION_ID}_${i}`,
        text: { type: "plain_text", text: clip(o.label, 75) },
        value: promptButtonValue(p.id, i),
        ...(o.style ? { style: o.style } : {}),
      })),
    },
  ];
}

export function answeredBlocks(p: { question: string; label: string; user: string }): unknown[] {
  return [
    { type: "section", text: { type: "mrkdwn", text: clip(p.question, 2900) } },
    { type: "context", elements: [{ type: "mrkdwn", text: `:white_check_mark: <@${p.user}> chose *${p.label.replace(/[*_~`]/g, "")}*` }] },
  ];
}

/** What the agent's thread receives for a click: who chose what, marked as a button answer. */
export const clickTurnText = (c: { user: string; label: string; value: string; question: string }) =>
  `[button] <@${c.user}> chose "${c.label}" (value: ${c.value}) in answer to: ${clip(c.question, 300)}`;
