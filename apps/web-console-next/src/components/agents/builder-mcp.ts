// Building agents over MCP in the console (AD-39, design §7b).

/** What the consent page sends: building is its own choice, never implied. */
export function consentBody(picked: Iterable<string>, allAgents: boolean, builder: boolean, createFreely = false): { approve: true; agents: string[]; allAgents: boolean; builder?: true; createFreely?: true } {
  // SR-4: creating without asking only comes with building.
  return { approve: true, agents: [...picked], allAgents, ...(builder ? { builder: true as const } : {}), ...(builder && createFreely ? { createFreely: true as const } : {}) };
}

/** Allow is possible once there is something to grant: agents to act as, or building. */
export const canAllow = (picked: number, allAgents: boolean, builder: boolean) => allAgents || picked > 0 || builder;

/** The lines a builder approval shows ("+ search (brokecrm): allow"), or null for other calls. */
export function approvalChange(tool: string, input: Record<string, unknown>): string[] | null {
  if (!tool.startsWith("builder_")) return null;
  const change = input.change;
  return Array.isArray(change) && change.every((l) => typeof l === "string") ? (change as string[]) : [];
}

/** "Claude" from "mcp:Claude", for the draft's mark. */
export const editedViaClient = (via: string | null | undefined) => (via && via.startsWith("mcp:") ? via.slice(4) || "an MCP client" : null);
