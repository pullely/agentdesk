// An agent's mark: a stable colour from its id, and its initials.
const COLORS = ["#C2410C", "#0F766E", "#4338CA", "#13293D", "#9A3412", "#115E59"];

export function agentColor(id: string): string {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return COLORS[h % COLORS.length]!;
}

export function initials(name: string): string {
  const w = name.trim().split(/\s+/);
  return ((w[0]?.[0] ?? "A") + (w[1]?.[0] ?? "")).toUpperCase();
}
