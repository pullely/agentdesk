# agentdesk — load test report (AD-24, 2026-12-01)

Two harnesses drive the real code in-process (Node 22, SQLite D1, a fake
Slack Web API and a fake model). Each also runs at a small size in CI, so
these properties are rechecked on every change:
- [tests/slack-gateway-worker/src/load.test.ts](../../../tests/slack-gateway-worker/src/load.test.ts) covers the Slack ingress up to the hand-off.
- [tests/agent-runtime-worker/src/load.test.ts](../../../tests/agent-runtime-worker/src/load.test.ts) covers the per-thread `ThreadAgent` FIFO.

Reproduce with `LOAD=1 LOAD_REPORT=out.json pnpm --filter <tests package> test -- load`.

## 1. Slack ingress: what Slack waits for

The burst is 5,000 signed `app_mention` events across 250 bound channels, all sent at once. For each event the gateway:
1. verifies the HMAC;
2. looks up the installation and the binding in D1;
3. checks the plan quota (limits cached 60 s);
4. writes the `agent_inbox` row;
5. hands the turn to the runtime, which answers in 5 ms like a Durable Object persisting the turn.

| events | channels | ack p50 | ack p95 | ack p99 | max | wall | events/s | billing calls |
|---|---|---|---|---|---|---|---|---|
| 5,000 | 250 | 715.08 ms | 721.57 ms | 722.88 ms | 725.59 ms | 771.4 ms | 6,481.6 | 2 |

- Every event was acked `200` and handed off exactly once, and every one left an inbox row.
- The quota check fetched the plan limits twice for all 5,000 events: the 60 s cache works.
- The ack p95 grows with the burst because all 5,000 share one Node event loop. On Cloudflare, events spread over many isolates.
- At the CI size (300 events), the ack p95 is about 52 ms.
- Slack's limit is 3 s, so the margin is wide. The hand-off was already capped at 2 s (`handOff`): a slow hand-off finishes after the ack instead of blocking it.

## 2. The ThreadAgent FIFO: hand-off, queue depth, drain

200 threads each get a burst of 10 turns at once. Then every thread's alarm drains its queue concurrently, as separate Durable Objects would. The model answers in 20 ms per call.

| turns | hand-off p50 | hand-off p95 | p99 | max queue depth | drain | turns/s | runs recorded |
|---|---|---|---|---|---|---|---|
| 200 × 10 = 2,000 | 87.42 ms | 98 ms | 98.88 ms | 10 | 2086.2 ms | 958.7 | 2,000 |

- Every thread answered all its turns, once each and in the order they were sent. Nothing was dropped or duplicated.
- Queues drained to zero, and one run was recorded per turn.
- Queue depth equals the burst size (10), which is the design: one turn at a time per thread, with the rest waiting in the thread's SQLite FIFO.
- Throughput scales with the number of threads, not the number of turns: a busy thread queues, and other threads aren't slowed by it.

## What this does not measure

- **Cloudflare itself:** isolate scheduling, D1 latency over the network, Durable Object placement, and Workers AI latency. Those need real Slack traffic against stage, and that waits on the shared Slack app (`WAITING.md`).
- **One very hot thread:** it is serial by design, so it drains at one model call per turn.
- **Model and connector latency:** both are simulated (5 ms hand-off, 20 ms model).
