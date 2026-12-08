import type { JobFireOutcome, JobFireReason, JobSpec } from "@saas/contracts/jobs";
import type { JobsTenant } from "@saas/agent-core/jobs";
import type { Env } from "./env.js";

// agentdesk-agent-jobs: what a fire does. JB-3 ships the noop action, which
// records the fire as succeeded (or dry_run), so the scheduler can be proven
// on stage without calling anything; JB-5 makes the http action real.

export interface FireContext {
  env: Env;
  tenant: JobsTenant | null;
  job: { id: string; name: string; tz: string; spec: JobSpec };
  fire: {
    id: string;
    slot: string;
    reason: JobFireReason;
    labels: string[];
    params: Record<string, unknown>;
    events: unknown[];
    dryRun: boolean;
    by: string | null;
    at: number;
  };
  now: () => number;
}

export interface ActionResult {
  outcome: JobFireOutcome;
  httpStatus?: number | null;
  durationMs?: number | null;
  responseExcerpt?: string | null;
  captured?: Record<string, unknown> | null;
  runId?: string | null;
  error?: string | null;
  attempt?: number;
}

export async function runAction(ctx: FireContext): Promise<ActionResult> {
  if (ctx.fire.dryRun) return { outcome: "dry_run" };
  return { outcome: "succeeded" };
}
