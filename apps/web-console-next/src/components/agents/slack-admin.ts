import type { SlackAdmin } from "@saas/contracts/agents";

// agentdesk-slack-relay SR-2 — what the Slack card says about the
// management channel and the person's own link (pure, unit-tested).

export interface ManagementView {
  /** One line on where admin requests go. */
  channel: string;
  /** What to do next, if anything. */
  action: "reinstall" | "create" | null;
  /** The person's own link, or a nudge to make one. */
  mine: string;
}

export function managementView(a: SlackAdmin): ManagementView {
  const own = a.links.find((l) => l.you);
  const mine = own ? `Your Slack account (${own.slackUserId}) is linked.` : "Your Slack account is not linked. In Slack, type /agent link.";
  if (a.managementChannel) {
    const name = a.managementChannel.name ? `#${a.managementChannel.name}` : a.managementChannel.channelId;
    return { channel: `Admin requests go to ${name} (private).`, action: null, mine };
  }
  if (a.needsReinstall) return { channel: "No management channel yet: reinstall the Slack app to let agentdesk create a private one.", action: "reinstall", mine };
  return { channel: "No management channel yet.", action: a.isAdmin ? "create" : null, mine };
}

/** The one-time link's token from /slack/link?t=… (only the shape agentdesk issues). */
export function linkTicket(raw: string | null | undefined): string | null {
  return raw && /^slk_[a-f0-9]{48}$/.test(raw) ? raw : null;
}

/** Where a Slack card's "Review in agentdesk" lands: the agent's MCP tab in the org it belongs to. */
export function reviewTarget(orgs: { id: string; slug: string }[], org: string | null, agent: string | null): string | null {
  const o = org ? orgs.find((x) => x.id === org) : undefined;
  if (!o) return null;
  // A request with no agent yet (creating one, SR-4/SR-6) waits on Connections.
  if (!agent) return `/orgs/${o.slug}/connections`;
  return /^prj_[a-f0-9]{32}$/.test(agent) ? `/orgs/${o.slug}/agents/${agent}?tab=mcp` : null;
}
