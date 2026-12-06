// `cloudflare:workers` under Node: the DurableObject base class only.
export class DurableObject<E = unknown> {
  ctx: unknown;
  env: E;
  constructor(ctx: unknown, env: E) {
    this.ctx = ctx;
    this.env = env;
  }
}

/** The WorkerEntrypoint base class (named entrypoints reached over service bindings). */
export class WorkerEntrypoint<E = unknown> {
  ctx: unknown;
  env: E;
  constructor(ctx: unknown, env: E) {
    this.ctx = ctx;
    this.env = env;
  }
}
