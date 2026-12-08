// Building agents over MCP in the console (AD-39, design §7b).

import type { McpCapabilityMode, McpCapabilityName } from "@saas/contracts/agents";

/** What the consent page sends: building is its own choice, never implied. */
export function consentBody(picked: Iterable<string>, allAgents: boolean, builder: boolean, createFreely = false): { approve: true; agents: string[]; allAgents: boolean; builder?: true; createFreely?: true } {
  // SR-4: creating without asking only comes with building.
  return { approve: true, agents: [...picked], allAgents, ...(builder ? { builder: true as const } : {}), ...(builder && createFreely ? { createFreely: true as const } : {}) };
}

/** Allow is possible once there is something to grant: agents to act as, or building. */
export const canAllow = (picked: number, allAgents: boolean, builder: boolean) => allAgents || picked > 0 || builder;

/** The lines a builder or job approval shows ("+ search (brokecrm): allow"), or null for other calls. */
export function approvalChange(tool: string, input: Record<string, unknown>): string[] | null {
  const store = storeChange(tool, input);
  if (store) return store;
  if (!tool.startsWith("builder_") && !tool.startsWith("job_")) return null;
  const change = input.change;
  return Array.isArray(change) && change.every((l) => typeof l === "string") ? (change as string[]) : [];
}

/** "Claude" from "mcp:Claude", for the draft's mark. */
export const editedViaClient = (via: string | null | undefined) => (via && via.startsWith("mcp:") ? via.slice(4) || "an MCP client" : null);

/** What an MCP client may do as the agent, in the MCP tab's order, with each one's default. */
export const MCP_CAPS: { key: McpCapabilityName; label: string; hint: string; default: McpCapabilityMode }[] = [
  { key: "slack.read", label: "Read where it is present", hint: "inbox_list, thread_read, channel_list — its mentions, DMs and threads only", default: "allow" },
  { key: "slack.post", label: "Post as the agent", hint: "message_post, reaction_add — in channels it is in, with a \"via\" line", default: "approve" },
  { key: "agent.ask", label: "Ask the agent", hint: "agent_ask — run the agent itself and return its answer", default: "allow" },
  { key: "tools.use", label: "Use its tools", hint: "the agent's granted tools, under the same grants", default: "allow" },
  // agentdesk-agent-datastore DS-6 (design §5).
  { key: "store.read", label: "Read the datastore", hint: "store_list_stores, store_get, store_list — the agent's stores; values come back marked untrusted", default: "allow" },
  {
    key: "store.write",
    label: "Change the datastore",
    hint: "store_put, store_update, store_delete — what the agent will later read and act on. A bookkeeping relay that writes often needs Allow.",
    default: "approve",
  },
  // agentdesk-agent-jobs JB-7 (design §8).
  { key: "jobs.read", label: "Read jobs", hint: "job_list, job_get, job_fires — the agent's jobs and their history, without secrets", default: "allow" },
  {
    key: "jobs.write",
    label: "Change jobs",
    hint: "job_create, job_update, job_delete, job_pause, job_resume, job_secret_set — setting a secret always asks first",
    default: "approve",
  },
  { key: "jobs.run", label: "Run jobs now", hint: "job_run — fire a job once, optionally as a dry run", default: "approve" },
];

/** The mode a capability shows: the saved one, else its default. */
export const capabilityMode = (caps: Partial<Record<McpCapabilityName, McpCapabilityMode>> | undefined, key: McpCapabilityName): McpCapabilityMode =>
  caps?.[key] ?? MCP_CAPS.find((c) => c.key === key)?.default ?? "off";

/** What saving one toggle sends. */
export const capabilityPatch = (key: McpCapabilityName, mode: McpCapabilityMode): Partial<Record<McpCapabilityName, McpCapabilityMode>> => ({ [key]: mode });

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/**
 * A store write waiting for approval, as the Slack card shows it (DS-5):
 * "Put settings / release_day (if at version 0)", then the value or patch,
 * clipped to 1,500 characters. Null for anything that is not a store write.
 */
export function storeChange(tool: string, input: Record<string, unknown>): string[] | null {
  if (tool !== "store_put" && tool !== "store_update" && tool !== "store_delete") return null;
  const at = `${String(input.store ?? "")} / ${clip(String(input.key ?? ""), 200)}`;
  const ver = input.if_version !== undefined && input.if_version !== null ? ` (if at version ${String(input.if_version)})` : "";
  if (tool === "store_delete") return [`Delete ${at}${ver}`];
  const body =
    tool === "store_put"
      ? JSON.stringify(input.value ?? null)
      : JSON.stringify(Object.fromEntries(["merge", "increment", "append"].filter((k) => input[k] !== undefined).map((k) => [k, input[k]])));
  const ttl = input.ttl_seconds !== undefined && input.ttl_seconds !== null ? `, expires in ${String(input.ttl_seconds)} s` : "";
  return [`${tool === "store_put" ? "Put" : "Update"} ${at}${ver}${ttl}`, clip(body, 1500)];
}
