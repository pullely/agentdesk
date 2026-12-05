// An agent's mark: a stable colour from its id, and its initials.
// CR-2: each is at least 4.5:1 against the white initials.
const COLORS = ["#B34E00", "#1E7E34", "#6E44C8", "#0051C3", "#9A3B00", "#00708A"];

export function agentColor(id: string): string {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return COLORS[h % COLORS.length]!;
}

export function initials(name: string): string {
  const w = name.trim().split(/\s+/);
  return ((w[0]?.[0] ?? "A") + (w[1]?.[0] ?? "")).toUpperCase();
}
