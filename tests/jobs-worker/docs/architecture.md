# jobs-worker-tests — architecture

- `fake-do.ts`: DurableObjectState with storage.sql over node:sqlite and a recorded alarm.
- `sqlite-d1.ts`: a D1 binding over an in-memory SQLite database with every migration applied.
- `cf-workers-stub.ts`: the DurableObject base class.
