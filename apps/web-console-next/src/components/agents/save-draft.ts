import type { Bot, BotConfigVersion, BotProfile } from "@saas/contracts/agents";
import type { ApiResult } from "@/lib/api";

// agentdesk AD-33: saving an agent's instructions & model. The profile and the
// draft are independent writes, so they go together; an unchanged profile is
// not written. The page shows the saved draft at once (withSavedDraft) rather
// than waiting for the refetch, which took ~4 s on stage.

export interface SaveDraftInput {
  profileExists: boolean;
  /** description is optional so callers that do not edit it leave it alone (CR-5 edits it). */
  before: { displayName: string; avatarUrl: string; description?: string };
  profile: { displayName: string; avatarUrl: string; description?: string };
  draft: { systemPrompt: string; modelRef: string; providerKeyId: string | null; params: { temperature: number; maxSteps: number } };
}

export interface SaveDraftDeps {
  updateProfile: (body: { displayName: string; avatarUrl?: string; description?: string }) => Promise<ApiResult<BotProfile>>;
  updateDraft: (body: SaveDraftInput["draft"]) => Promise<ApiResult<BotConfigVersion>>;
}

export type SaveDraftResult =
  | { ok: true; draft: BotConfigVersion; profile: BotProfile | null }
  | { ok: false; title: string; message: string };

export function profileChanged(input: Pick<SaveDraftInput, "profileExists" | "before" | "profile">): boolean {
  return (
    !input.profileExists ||
    input.profile.displayName !== input.before.displayName ||
    input.profile.avatarUrl !== input.before.avatarUrl ||
    (input.profile.description !== undefined && input.profile.description !== (input.before.description ?? ""))
  );
}

export async function saveDraft(deps: SaveDraftDeps, input: SaveDraftInput): Promise<SaveDraftResult> {
  const { displayName, avatarUrl, description } = input.profile;
  const [profile, draft] = await Promise.all([
    profileChanged(input) ? deps.updateProfile({ displayName, ...(avatarUrl ? { avatarUrl } : {}), ...(description !== undefined ? { description } : {}) }) : Promise.resolve(null),
    deps.updateDraft(input.draft),
  ]);
  if (profile && !profile.ok) return { ok: false, title: "Profile not saved", message: profile.error.message };
  if (!draft.ok) return { ok: false, title: "Draft not saved", message: draft.error.message };
  return { ok: true, draft: draft.data, profile: profile && profile.ok ? profile.data : null };
}

/** The cached bot with the saved draft (and profile, when one was written) in place. */
export function withSavedDraft(old: Bot | undefined, saved: { draft: BotConfigVersion; profile: BotProfile | null }): Bot | undefined {
  if (!old) return old;
  return { ...old, draft: saved.draft, ...(saved.profile ? { profile: saved.profile } : {}) };
}
