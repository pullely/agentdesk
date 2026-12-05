import { profileChanged, saveDraft, withSavedDraft, type SaveDraftInput } from "@web-console-next/components/agents/save-draft";

// agentdesk AD-33: Save draft on the agent page.

const draft = { id: "v2", version: 2 } as never;
const profile = { displayName: "Ops" } as never;
const input = (over: Partial<SaveDraftInput> = {}): SaveDraftInput => ({
  profileExists: true,
  before: { displayName: "Ops", avatarUrl: "" },
  profile: { displayName: "Ops", avatarUrl: "" },
  draft: { systemPrompt: "p", modelRef: "workers-ai:@cf/zai-org/glm-5.3", providerKeyId: null, params: { temperature: 0.3, maxSteps: 8 } },
  ...over,
});

type Res<T> = { ok: true; data: T; meta: { requestId: string; cursor: null } } | { ok: false; error: { code: string; message: string } };
const okRes = <T,>(data: T): Res<T> => ({ ok: true, data, meta: { requestId: "r", cursor: null } });

function deps(delayMs = 30) {
  const log: string[] = [];
  const calls = { profile: 0, draft: 0 };
  const next: { profile?: Res<never>; draft?: Res<never> } = {};
  const later = <T,>(name: "profile" | "draft", value: Res<T>) =>
    new Promise<Res<T>>((resolve) => {
      calls[name]++;
      log.push(`start ${name}`);
      const v = (next[name] as Res<T> | undefined) ?? value;
      delete next[name];
      setTimeout(() => (log.push(`end ${name}`), resolve(v)), delayMs);
    });
  return {
    log,
    calls,
    next,
    updateProfile: () => later("profile", okRes(profile)) as never,
    updateDraft: () => later("draft", okRes(draft)) as never,
  };
}

describe("Save draft (AD-33)", () => {
  it("writes the profile and the draft together, not one after the other", async () => {
    const d = deps();
    const r = await saveDraft(d, input({ profile: { displayName: "Ops bot", avatarUrl: "" } }));
    expect(r).toEqual({ ok: true, draft, profile });
    expect(d.log.slice(0, 2)).toEqual(["start profile", "start draft"]);
  });

  it("leaves an unchanged profile alone", async () => {
    const d = deps(0);
    const r = await saveDraft(d, input());
    expect(d.calls.profile).toBe(0);
    expect(r).toEqual({ ok: true, draft, profile: null });
  });

  it("writes the profile when the agent has none yet", () => {
    expect(profileChanged(input({ profileExists: false }))).toBe(true);
    expect(profileChanged(input({ profile: { displayName: "Ops", avatarUrl: "https://x/a.png" } }))).toBe(true);
    expect(profileChanged(input())).toBe(false);
  });

  it("names which write failed", async () => {
    const d = deps(0);
    d.next.draft = { ok: false, error: { code: "validation", message: "bad model" } };
    expect(await saveDraft(d, input())).toEqual({ ok: false, title: "Draft not saved", message: "bad model" });
    d.next.profile = { ok: false, error: { code: "x", message: "too long" } };
    expect(await saveDraft(d, input({ profileExists: false }))).toEqual({ ok: false, title: "Profile not saved", message: "too long" });
  });

  it("puts the saved draft into the cached bot at once, keeping the rest", () => {
    const old = { profile: { displayName: "Old" }, draft: { id: "v1" }, published: { id: "p1" } } as never;
    expect(withSavedDraft(old, { draft, profile: null })).toEqual({ profile: { displayName: "Old" }, draft, published: { id: "p1" } });
    expect(withSavedDraft(old, { draft, profile })).toMatchObject({ profile, draft });
    expect(withSavedDraft(undefined, { draft, profile })).toBeUndefined();
  });
});
