import type { AgentRelay } from "@saas/contracts/agents";

// agentdesk-slack-relay SR-8 — the Relays card: Claude sessions' threads in
// Slack, live ones first (pure, unit-tested).

export interface RelayRow {
  id: string;
  title: string;
  /** "Claude via Deploy relay" */
  who: string;
  /** "in progress · step 3/7", "waiting for an answer", "paused", "stopped", "ended" */
  state: string;
  live: boolean;
  openQuestions: number;
  threadUrl: string;
  lastActivityAt: string;
}

/** A link that opens the thread in Slack. */
export const threadUrl = (r: Pick<AgentRelay, "channelId" | "threadTs">) => `https://slack.com/archives/${r.channelId}/p${r.threadTs.replace(".", "")}`;

export function relayRows(relays: readonly AgentRelay[]): RelayRow[] {
  const rows = relays.map((r): RelayRow => {
    const live = r.status === "open" || r.status === "paused";
    const state =
      r.status === "open"
        ? r.openQuestions > 0 || r.waiting
          ? "waiting for an answer"
          : ["in progress", r.statusLine].filter(Boolean).join(" · ")
        : r.status;
    return {
      id: r.id,
      title: r.title,
      who: `${r.clientName ?? "An MCP client"} via ${r.agentName ?? "an agent"}`,
      state,
      live,
      openQuestions: r.openQuestions,
      threadUrl: threadUrl(r),
      lastActivityAt: r.lastActivityAt,
    };
  });
  return rows.sort((a, b) => Number(b.live) - Number(a.live) || b.lastActivityAt.localeCompare(a.lastActivityAt));
}
