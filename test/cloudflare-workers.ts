/** Stand-in for the Workers runtime module in unit tests (see vite.config.ts). */
export class WorkerEntrypoint<E = unknown> {
  env: E
  constructor(_ctx: unknown, env: E) {
    this.env = env
  }
}
