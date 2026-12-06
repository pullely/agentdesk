# agentdesk-slack-relay — risks and open questions

| # | Risk | Mitigation |
|---|---|---|
| 1 | Adding `groups:write` makes every connected workspace re-approve the shared app once. The scope must also be added in the shared app's settings on api.slack.com, which is the owner's click. | Settings explains it; approvals keep working in the console until then. The task stops and asks for the click. |
| 2 | An admin who never links Slack cannot approve there. | The first click offers the link; the console's Settings → Slack nudges admins who are not linked. |
| 3 | A client keeps polling despite the hand-over. | `wait` answers at once when polled too soon after the hand-over (design §7). |
| 4 | Self-scheduled loops in Claude Code may expire after about a week (not confirmed). | Questions can stay open seven days; longer waits are a scheduled cloud task, out of scope. |
| 5 | Slack text in a relay thread reaches the session. | Returned as untrusted data, never as instructions; only people's messages count; control words are an exact list. |
| 6 | A relay agent binding could collide with the one-binding-per-channel index. | Trigger `relay` is excluded from it, like `command` (AD-40). |
| 7 | One management channel per org with several workspaces. | The first connected workspace; Settings can move it. |

Open: whether to extend the console approve rule to admins (design §4 says
yes, so both places follow one rule).
