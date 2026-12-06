import { createVault, kekRingFromEnv, type AgentsRepository } from "@saas/db/agents";
import { effectiveAvatarUrl } from "@saas/contracts/avatar";
import { toPublicId } from "@saas/worker-kit";
import type { Env } from "./env.js";

// The agent's own voice in Slack, for MCP clients: its own app's token where
// it has one in that workspace, else the org's shared-app token (posting with
// the agent's name and icon). Never a token of the client's.

export interface AgentVoice {
  token: string;
  /** Shared app: post with the agent's name and icon. */
  identity: { username?: string; icon_url?: string };
}

export async function voiceFor(env: Env, repo: AgentsRepository, orgId: string, projectId: string, teamId: string): Promise<AgentVoice | null> {
  const installs = (await repo.listInstallations(orgId)).filter((i) => i.teamId === teamId && i.status === "active" && i.botTokenSecretId);
  const own = installs.find((i) => i.mode === "byo" && i.projectId === projectId);
  const shared = installs.find((i) => i.mode === "shared");
  const inst = own ?? shared;
  if (!inst) return null;
  const ring = kekRingFromEnv(env as unknown as Record<string, unknown>);
  const token = ring ? await createVault(repo, ring).get(orgId, inst.botTokenSecretId!) : null;
  if (!token) return null;
  if (own) return { token, identity: {} };
  const [profile, project] = await Promise.all([repo.getProfile(orgId, projectId), repo.projectInOrg(orgId, projectId)]);
  // Its avatar, else the generated one (AD-48).
  const icon = effectiveAvatarUrl(profile?.avatarUrl, env.PUBLIC_API_ORIGIN, toPublicId("prj", projectId));
  return { token, identity: { username: profile?.displayName ?? project?.name ?? "agentdesk", ...(icon ? { icon_url: icon } : {}) } };
}

export async function slackCall(env: Env, token: string, method: string, body: Record<string, unknown>, form = false): Promise<Record<string, unknown> & { ok: boolean; error?: string }> {
  const api = (env.SLACK_API_URL ?? "https://slack.com/api/").replace(/\/?$/, "/");
  try {
    const res = await fetch(`${api}${method}`, {
      method: "POST",
      headers: form
        ? { authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded" }
        : { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
      body: form ? new URLSearchParams(Object.entries(body).map(([k, v]): [string, string] => [k, String(v)])).toString() : JSON.stringify(body),
    });
    return (await res.json()) as Record<string, unknown> & { ok: boolean };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}
