import { answersSummary, grantSummary, instructionsSummary, timeAgo } from "@web-console-next/components/agents/builder/model";

// CR-7 (agent builder layout): the one-line summaries behind the sub-tabs,
// the phone rows and the summary column.

describe("summaries", () => {
  it("counts tools and the ones that ask first", () => {
    expect(grantSummary([])).toBe("None yet");
    expect(
      grantSummary([
        { serverId: "builtin", toolName: "a", mode: "allow" },
        { serverId: "mcs_1", toolName: "b", mode: "approve" },
      ]),
    ).toBe("2 granted · 1 ask first");
    expect(grantSummary([{ serverId: "builtin", toolName: "a", mode: "allow" }])).toBe("1 granted");
  });
  it("lists where it answers", () => {
    expect(answersSummary([])).toBe("Not in Slack yet");
    expect(
      answersSummary([
        { teamId: "T", channelId: "C1", runs: "published", trigger: "mention", commandSlug: null },
        { teamId: "T", channelId: "", runs: "published", trigger: "dm", commandSlug: null },
      ]),
    ).toBe("@mention in C1, Direct messages");
  });
  it("measures the instructions and counts the variables they use", () => {
    expect(instructionsSummary("  ")).toBe("Not written yet");
    expect(instructionsSummary("Be brief.")).toBe("9 characters");
    expect(instructionsSummary("Hi {{user_name}}")).toBe("16 characters · 1 variable");
    expect(instructionsSummary("{{bot_name}} {{date}}")).toBe("21 characters · 2 variables");
  });
  it("says how long ago a run started", () => {
    const now = Date.parse("2026-12-05T12:00:00Z");
    expect(timeAgo("2026-12-05T11:59:30Z", now)).toBe("just now");
    expect(timeAgo("2026-12-05T11:56:00Z", now)).toBe("4 min ago");
    expect(timeAgo("2026-12-05T09:00:00Z", now)).toBe("3 h ago");
    expect(timeAgo("2026-12-03T12:00:00Z", now)).toBe("2 d ago");
    expect(timeAgo("2026-12-05T12:01:00Z", now)).toBe("just now");
  });
});
