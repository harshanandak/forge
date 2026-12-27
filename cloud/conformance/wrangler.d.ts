declare module "wrangler" {
  export function unstable_startWorker(options: object): Promise<{
    readonly raw: import("node:events").EventEmitter;
    dispose(): Promise<void>;
  }>;
}
