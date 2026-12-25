import { platform } from "node:os";
import { expect, test } from "bun:test";
import {
  retryBusyStep,
  retryBusySync,
} from "../../src/assembly/report-delivery-state.ts";

const busy = () => Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.floor(sorted.length / 2)].toFixed(2));
}

test("busy step: always busy, async retry cadence", async () => {
  const elapsed: number[] = [];
  let calls = 0;
  for (let rep = 0; rep < 5; rep += 1) {
    calls = 0;
    const t0 = performance.now();
    await retryBusyStep(async () => {
      calls += 1;
      throw busy();
    }).catch(() => undefined);
    elapsed.push(performance.now() - t0);
  }
  console.log(
    "BENCH " +
      JSON.stringify({
        case: "busy-step-async-always-busy",
        os: platform(),
        node: process.version,
        attemptsBeforeError: calls,
        medianMs: median(elapsed),
        minMs: Number(Math.min(...elapsed).toFixed(2)),
        maxMs: Number(Math.max(...elapsed).toFixed(2)),
        samples: elapsed.length,
        note: "fixed 10 ms wait, no backoff or jitter",
      }),
  );
  expect(calls).toBe(50);
}, 30_000);

test("busy step: busy 20 times then succeeds, async", async () => {
  let calls = 0;
  const t0 = performance.now();
  await retryBusyStep(async () => {
    calls += 1;
    if (calls <= 20) throw busy();
    return "ok";
  });
  const elapsedMs = performance.now() - t0;
  console.log(
    "BENCH " +
      JSON.stringify({
        case: "busy-step-async-recovers-after-20",
        os: platform(),
        calls,
        elapsedMs: Number(elapsedMs.toFixed(2)),
      }),
  );
  expect(calls).toBe(21);
}, 30_000);

test("busy step: always busy, sync retry blocks the event loop", async () => {
  const elapsed: number[] = [];
  let calls = 0;
  for (let rep = 0; rep < 5; rep += 1) {
    calls = 0;
    const t0 = performance.now();
    try {
      retryBusySync(() => {
        calls += 1;
        throw busy();
      });
    } catch (error) {
      expect(error).toBeDefined();
    }
    elapsed.push(performance.now() - t0);
  }
  console.log(
    "BENCH " +
      JSON.stringify({
        case: "busy-step-sync-always-busy",
        os: platform(),
        attemptsBeforeError: calls,
        medianMs: median(elapsed),
        samples: elapsed.length,
        note: "Atomics.wait blocks the whole thread between attempts",
      }),
  );
  expect(calls).toBe(50);
}, 30_000);
