import { error, ingest } from "./ingest.ts";
import type { IngestEnv } from "./ingest.ts";

export function createWorker(clock = Date.now) {
  return {
    async fetch(request: Request, env: IngestEnv): Promise<Response> {
      if (new URL(request.url).pathname !== "/v1/batches")
        return error(404, "not_found");
      if (request.method !== "POST") return error(405, "method_not_allowed");
      return ingest(request, env, clock);
    },
  };
}

export default createWorker();
