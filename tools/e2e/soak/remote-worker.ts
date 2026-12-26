type Obj = Record<string, unknown>;

interface CommandReply {
  readonly status: number;
  readonly ok: boolean;
  readonly code?: string;
  readonly elapsedMs: number;
  readonly body: unknown;
  readonly error?: string;
}

interface WorkerRequest {
  readonly mode:
    | "claim-burst"
    | "command"
    | "replay-burst"
    | "write-burst"
    | "mixed-tick";
  readonly url: string;
  readonly principal: string;
  readonly issue?: string;
  readonly ttlSeconds?: number;
  readonly tool?: string;
  readonly input?: Obj;
  readonly count?: number;
  readonly concurrency?: number;
  readonly startAtMs?: number;
  readonly intentPrefix?: string;
  readonly seed?: number;
}

async function postJson(
  url: string,
  path: string,
  payload: Obj,
  timeoutMs = 15_000,
): Promise<CommandReply> {
  const start = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const text = await response.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    const rec =
      typeof body === "object" && body !== null
        ? (body as Obj)
        : undefined;
    const err =
      rec && typeof rec.error === "object" && rec.error !== null
        ? (rec.error as Obj)
        : undefined;
    return {
      status: response.status,
      ok: response.ok && rec?.ok === true,
      code: typeof err?.code === "string" ? err.code : undefined,
      elapsedMs: Math.round((performance.now() - start) * 100) / 100,
      body,
    };
  } catch (error) {
    return {
      status: 0,
      ok: false,
      code: "NETWORK_ERROR",
      elapsedMs: Math.round((performance.now() - start) * 100) / 100,
      body: null,
      error: error instanceof Error ? error.name : "Error",
    };
  } finally {
    clearTimeout(timer);
  }
}

async function waitUntil(targetMs?: number): Promise<void> {
  if (!targetMs) return;
  const delta = targetMs - Date.now();
  if (delta > 0 && delta < 30_000) await Bun.sleep(delta);
}

async function runPool<T>(
  total: number,
  concurrency: number,
  work: (index: number) => Promise<T>,
): Promise<T[]> {
  const results: T[] = new Array<T>(total);
  let cursor = 0;
  const workers = Array.from(
    { length: Math.min(total, Math.max(1, concurrency)) },
    async () => {
      while (true) {
        const index = cursor++;
        if (index >= total) break;
        results[index] = await work(index);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

const raw = await new Response(Bun.stdin.stream()).text();
const req = JSON.parse(raw) as WorkerRequest;

if (!req.url.startsWith("http://127.0.0.1:")) {
  process.stderr.write("Refusing non-loopback target URL\n");
  process.exit(2);
}

if (req.mode === "command") {
  await waitUntil(req.startAtMs);
  const reply = await postJson(req.url, "/command", {
    tool: req.tool ?? "",
    input: req.input ?? {},
    principal: req.principal,
  });
  process.stdout.write(`${JSON.stringify(reply)}\n`);
} else if (req.mode === "claim-burst") {
  const count = req.count ?? 5;
  const concurrency = req.concurrency ?? count;
  await waitUntil(req.startAtMs);
  const replies = await runPool(count, concurrency, (i) =>
    postJson(req.url, "/command", {
      tool: "issue_claim",
      input: {
        id: req.issue,
        ttlSeconds: req.ttlSeconds ?? 60,
        intent_id: `${req.intentPrefix ?? "cb"}-${i}`,
      },
      principal: `${req.principal}-${i}`,
    }),
  );
  process.stdout.write(`${JSON.stringify({ replies })}\n`);
} else if (req.mode === "replay-burst") {
  const count = req.count ?? 10;
  const concurrency = req.concurrency ?? 4;
  await waitUntil(req.startAtMs);
  const replies = await runPool(count, concurrency, () =>
    postJson(req.url, "/command", {
      tool: req.tool ?? "issue_comment",
      input: req.input ?? {},
      principal: req.principal,
    }),
  );
  process.stdout.write(`${JSON.stringify({ replies })}\n`);
} else if (req.mode === "write-burst") {
  const count = req.count ?? 10;
  const concurrency = req.concurrency ?? 2;
  await waitUntil(req.startAtMs);
  const replies = await runPool(count, concurrency, (i) =>
    postJson(req.url, "/command", {
      tool: req.tool ?? "issue_comment",
      input:
        req.tool === "issue_create"
          ? {
              title: `${req.intentPrefix ?? "wb"}-${i}`,
              intent_id: `${req.intentPrefix ?? "wb"}-${i}`,
            }
          : {
              id: req.issue,
              body: `${req.intentPrefix ?? "wb"}-${i}`,
              intent_id: `${req.intentPrefix ?? "wb"}-${i}`,
            },
      principal: req.principal,
    }),
  );
  process.stdout.write(`${JSON.stringify({ replies })}\n`);
} else {
  process.stderr.write(`Unknown worker mode: ${req.mode}\n`);
  process.exit(2);
}
