import { Database } from "bun:sqlite";
import { existsSync, writeSync } from "node:fs";
import { createWorker } from "../../field-reports/src/worker.ts";
import { LocalD1 } from "../../field-reports/test/d1.ts";
import { IP, KEYRING } from "../../field-reports/test/fixtures.ts";
import { reserveAttempt } from "../../src/assembly/report-delivery.ts";
import { prepareSendSession } from "../../src/assembly/report-delivery-state.ts";
import {
  createReportPost,
  type ReportPostRequest,
} from "../../src/adapters/http/report-post.ts";
import { sharingTimestamp } from "../../src/assembly/report-sharing.ts";
import { LocalState } from "../../src/assembly/state.ts";
export function openFileD1(
  path: string,
  migrations: readonly string[] = [],
): LocalD1 {
  const db = new LocalD1([]);
  db.sqlite.close();
  (db as { sqlite: Database }).sqlite = new Database(path, { strict: true });
  db.sqlite.exec("PRAGMA foreign_keys = ON");
  for (const migration of migrations) db.sqlite.exec(migration);
  return db;
}
const [mode, device, dbFile, nowText, releaseFile] = process.argv.slice(2);
const print = (value: unknown) => writeSync(1, `${JSON.stringify(value)}\n`);
function waitRelease() {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  while (!existsSync(releaseFile!)) Atomics.wait(wait, 0, 0, 10);
}
if (import.meta.main && mode !== "crash") {
  print({ error: "unknown fixture mode" });
  process.exitCode = 1;
} else if (import.meta.main) {
  try {
    const now = Number(nowText);
    Date.now = () => now;
    const state = LocalState.deviceRecords(device!);
    const owner = (await state.open(true))!;
    try {
      const session = await prepareSendSession(owner, {
        now,
        sessionId: "crash",
        requestId: "send-crash",
      });
      if (!session) throw new Error("missing send session");
      if (!reserveAttempt(owner, session, now))
        throw new Error("attempt reservation refused");
      const db = openFileD1(dbFile!);
      const worker = createWorker(() => now);
      let workerStatus = 0;
      const request: ReportPostRequest = async (_url, init) => {
        const incoming = new Request("https://example.invalid/v1/batches", {
          method: "POST",
          headers: { ...init.headers, "CF-Connecting-IP": IP },
          body: init.body,
        });
        const response = await worker.fetch(incoming, {
          DB: db,
          HMAC_KEYS: KEYRING,
          RATE_LIMIT: { limit: () => Promise.resolve({ success: true }) },
        });
        workerStatus = response.status;
        return Response.json({ error: "unavailable" }, { status: 503 });
      };
      const post = createReportPost({
        origin: "https://field-reports.invalid",
        request,
      });
      const dayText = sharingTimestamp(session.frozen.day).slice(0, 10);
      const outcome = await post.post({
        body: session.frozen.body,
        day: dayText,
        digest: session.frozen.digest,
      });
      const stored = db.sqlite
        .query(
          "SELECT COUNT(*) AS n FROM ingest_batches WHERE day=? AND digest=?",
        )
        .get(dayText, session.frozen.digest) as { n: number } | null;
      const committed =
        outcome.kind === "retryable" && workerStatus === 200 && stored?.n === 1;
      print({
        committed,
        ...(committed
          ? {
              day: session.frozen.day,
              body: session.frozen.body,
              digest: session.frozen.digest,
            }
          : {
              error: `batch not stored (worker ${workerStatus}, rows ${stored?.n ?? 0})`,
            }),
      });
      if (!committed) process.exitCode = 1;
      waitRelease();
    } finally {
      await state.close();
    }
  } catch (error) {
    print({ error: error instanceof Error ? error.message : String(error) });
    process.exitCode = 1;
  }
}
