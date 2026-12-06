// An agent's mark: a stable colour from its id, and its initials. The colour
// is the one the generated avatar uses (AD-48, @saas/contracts/avatar); each
// is at least 4.5:1 against white (CR-2).
import { avatarColor } from "@saas/contracts/avatar";

export const agentColor = avatarColor;

export function initials(name: string): string {
  const w = name.trim().split(/\s+/);
  return ((w[0]?.[0] ?? "A") + (w[1]?.[0] ?? "")).toUpperCase();
}
