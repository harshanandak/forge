import { error, ingest } from "./ingest.ts";
import type { IngestEnv } from "./ingest.ts";
import { admin, rankDaily } from "./rank.ts";

interface Env extends IngestEnv {
  ADMIN_TOKEN?: string;
}

export function createWorker(clock = Date.now) {
  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname === "/v1/batches") {
        if (request.method !== "POST") return error(405, "method_not_allowed");
        return ingest(request, env, clock);
      }
      if (
        url.pathname === "/v1/admin/candidates" ||
        url.pathname === "/v1/admin/ack"
      ) {
        try {
          return await admin(request, url, env.ADMIN_TOKEN, env.DB, clock);
        } catch {
          return error(503, "unavailable");
        }
      }
      return error(404, "not_found");
    },
    async scheduled(
      event: { cron: string; scheduledTime: number },
      env: Env,
    ): Promise<void> {
      if (event.cron !== "0 1 * * *") return;
      try {
        await rankDaily(env.DB, clock());
      } catch {
        throw new Error("field reports daily job failed");
      }
    },
  };
}

export default createWorker();
