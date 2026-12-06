import { relayRows, threadUrl } from "@web-console-next/components/agents/relays-model";
import type { AgentRelay } from "@saas/contracts/agents";

// agentdesk-slack-relay SR-8: the Relays card.

const relay = (o: Partial<AgentRelay>): AgentRelay => ({
  id: "rly_1",
  title: "Deploy",
  status: "open",
  statusLine: null,
  agent: "prj_1",
  agentName: "Deploy relay",
  client: "mcc_1",
  clientName: "Claude",
  teamId: "T1",
  channelId: "C0777777",
  threadTs: "1796537195.828899",
  openQuestions: 0,
  waiting: false,
  lastActivityAt: "2026-12-06T10:00:00Z",
  createdAt: "2026-12-06T09:00:00Z",
  ...o,
});

describe("relayRows (SR-8)", () => {
  it("says who relays, and the state in words", () => {
    const [r] = relayRows([relay({ statusLine: "step 3/7" })]);
    expect(r).toMatchObject({ who: "Claude via Deploy relay", state: "in progress · step 3/7", live: true });
    expect(relayRows([relay({ openQuestions: 1 })])[0]!.state).toBe("waiting for an answer");
    expect(relayRows([relay({ waiting: true })])[0]!.state).toBe("waiting for an answer");
    expect(relayRows([relay({ status: "stopped" })])[0]).toMatchObject({ state: "stopped", live: false });
  });
  it("puts live relays first, then the most recent", () => {
    const rows = relayRows([
      relay({ id: "a", status: "ended", lastActivityAt: "2026-12-06T12:00:00Z" }),
      relay({ id: "b", lastActivityAt: "2026-12-06T09:00:00Z" }),
      relay({ id: "c", status: "paused", lastActivityAt: "2026-12-06T11:00:00Z" }),
    ]);
    expect(rows.map((r) => r.id)).toEqual(["c", "b", "a"]);
  });
  it("links to the thread in Slack", () => {
    expect(threadUrl({ channelId: "C0777777", threadTs: "1796537195.828899" })).toBe("https://slack.com/archives/C0777777/p1796537195828899");
  });
});
