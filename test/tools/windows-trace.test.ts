import { expect, setDefaultTimeout, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  finishCounters,
  startCollector,
} from "../../tools/ci/windows-trace.ts";

setDefaultTimeout(1000);

const tick = '{"timestamp":"2026-11-04T03:00:01.500Z"}\n';
const privateError = new Error(
  "C:\\Users\\Private Name\\trace.blg: raw diagnostic",
);

function fakeCollector() {
  const child = Object.assign(new EventEmitter(), {
    kill(): boolean {
      child.emit("exit", 1, null);
      return child.emit("close", 1, null);
    },
  });
  return child;
}

async function finish(
  stop: ReturnType<typeof startCollector>,
  convert: () => Promise<string>,
) {
  const dir = mkdtempSync(join(tmpdir(), "windows-trace-"));
  const trace = join(dir, "trace.jsonl");
  try {
    await Bun.write(trace, tick);
    await Bun.write(
      trace + ".summary",
      JSON.stringify({ samples: 1, collectorFailure: await stop() }),
    );
    const result = await finishCounters(trace, convert);
    expect(await Bun.file(trace + ".summary").text()).toBe(result);
    expect(result).not.toContain("Private Name");
    expect(result).not.toContain("raw diagnostic");
    expect(await Bun.file(trace + ".error").exists()).toBe(false);
    return {
      summary: JSON.parse(result) as Record<string, unknown>,
      trace: await Bun.file(trace).text(),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a thrown or emitted typeperf spawn error survives close and skips relog", async () => {
  const child = fakeCollector();
  const stop = startCollector("trace", () => child);
  child.emit("error", privateError);
  child.emit("close", -1, null);
  const thrown = startCollector("trace", () => {
    throw privateError;
  });
  for (const failed of [stop, thrown]) {
    let conversions = 0;
    const result = await finish(failed, () => {
      conversions++;
      return Promise.resolve("");
    });
    expect(conversions).toBe(0);
    expect(result.summary).toMatchObject({
      samples: 1,
      collectorFailure: "spawn-error",
      counterSamples: 0,
    });
    expect(result.trace).toBe(tick);
  }
});

test("early close survives a failed relog without publishing its error", async () => {
  const child = fakeCollector();
  const stop = startCollector("trace", () => child);
  child.emit("close", 1, null);
  const result = await finish(stop, () => Promise.reject(privateError));
  expect(result.summary).toMatchObject({
    samples: 1,
    collectorFailure: "early-exit",
    counterSamples: 0,
  });
  expect(result.trace).toBe(tick);
});

test("exit before stop with delayed close retains partial counter data", async () => {
  const child = fakeCollector();
  const stop = startCollector("trace", () => child);
  child.emit("exit", 0, null);
  const pending = stop();
  child.emit("close", 0, null);
  const result = await finish(
    () => pending,
    () =>
      Bun.file(
        new URL("./fixtures/windows-writers.csv", import.meta.url),
      ).text(),
  );
  expect(result.summary).toMatchObject({
    collectorFailure: "early-exit",
    counterSamples: 2,
  });
  expect(result.trace).toContain('"diskQueueLength":13');
});

test("requested shutdown with a zero counter is healthy even on nonzero exit", async () => {
  const child = fakeCollector();
  const result = await finish(
    startCollector("trace", () => child),
    () =>
      Promise.resolve(
        '"(PDH-CSV 4.0) (UTC)(0)","\\\\host\\Processor(_Total)\\% Processor Time"\n"11/04/2026 03:00:01.000","0"',
      ),
  );
  expect(result.summary).not.toHaveProperty("collectorFailure");
  expect(result.summary.counterSamples).toBe(1);
  expect(result.trace).toContain('"cpuPercent":0');
});

test("empty and all-invalid counter logs report missing data separately from early exit", async () => {
  for (const csv of [
    "",
    '"time","\\\\host\\Process(node)\\IO Data Bytes/sec"\n"11/04/2026 03:00:01.000","-1"',
  ]) {
    const result = await finish(startCollector("trace", fakeCollector), () =>
      Promise.resolve(csv),
    );
    expect(result.summary.collectorFailure).toBe("no-usable-counters");
  }
});
