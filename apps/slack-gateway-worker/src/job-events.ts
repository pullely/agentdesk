import { createJobsRepository, type AgentPrompt } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import { toPublicId } from "@saas/worker-kit";
import type { Env } from "./env.js";

// agentdesk-agent-jobs JB-9: an answered prompt is an event for the agent's
// prompt jobs (design §2, §4). The catalog says first whether the agent has
// any enabled job with a prompt trigger, so agents without one cost nothing;
// then jobs-worker gets the facts (never the question or the value of
// anything else). Best-effort: the answer is recorded whatever happens here.

/** Who posted a prompt, as a prompt trigger's asked_by names it. */
export function askedByOf(askedBy: string): string {
  if (askedBy.startsWith("mcp:")) return toPublicId("mcc", askedBy.slice("mcp:".length));
  if (askedBy.startsWith("relay:")) return "relay";
  if (askedBy.startsWith("turn:")) return "turn";
  return askedBy;
}

export async function reportPromptAnswer(
  env: Env,
  a: { orgId: string; prompt: Pick<AgentPrompt, "id" | "projectId" | "askedBy">; choice: string; user: string; userName: string | null; at: string },
): Promise<boolean> {
  if (!env.JOBS_WORKER || !env.PLATFORM_DB) return false;
  try {
    const has = await createJobsRepository(createSqlExecutor(env.PLATFORM_DB)).hasEventJobs(a.orgId, a.prompt.projectId, "prompt");
    if (!has) return false;
    const res = await env.JOBS_WORKER.fetch("https://jobs-worker.internal/internal/jobs/event", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        orgId: a.orgId,
        projectId: a.prompt.projectId,
        kind: "prompt",
        facts: {
          kind: "prompt",
          prompt: toPublicId("mpr", a.prompt.id),
          choice: a.choice,
          by_user: a.user,
          by_name: a.userName,
          at: a.at,
          asked_by: askedByOf(a.prompt.askedBy),
        },
      }),
    });
    return res.ok;
  } catch (e) {
    console.error("slack-gateway: job event not sent", e instanceof Error ? e.message : "error");
    return false;
  }
}
