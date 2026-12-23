import { mock } from "bun:test";
import { stopCaptured } from "../../../src/adapters/process/windows-launch-stdio.ts";

let clock = 1000;
let advanceMs = 0;
let closeCalls = 0;
let stopCalls = 0;
let launches = 0;
let onOpen: (() => void) | undefined;

Object.defineProperty(performance, "now", {
  configurable: true,
  value: () => clock,
});

await mock.module("../../../src/adapters/process/windows-job.ts", () => ({
  openWindowsJob: () => {
    clock += advanceMs;
    onOpen?.();
    return {
      attach: () => undefined,
      activeCount: () => 0,
      members: () => [],
      terminations: () => stopCalls,
      stop: () => Promise.resolve((stopCalls++, [])),
      close: () => void closeCalls++,
    };
  },
}));

await mock.module(
  "../../../src/adapters/process/windows-launch-stdio.ts",
  () => ({
    stopCaptured,
    launchCaptured: () => {
      launches += 1;
      return Promise.resolve({
        pid: 123,
        exited: Promise.resolve(0),
        drained: Promise.resolve(),
        dispose: () => undefined,
      });
    },
  }),
);

const { runProcess } = await import("../../../src/adapters/process/run.ts");
const supervision = {
  cleanupTimeoutMs: 100,
  pollIntervalMs: 10,
  drainTimeoutMs: 50,
  maxConcurrent: 1,
};
const base = {
  cwd: import.meta.dirname,
  env: {},
  timeoutMs: 100,
  maxOutputBytes: 64,
};

async function runCase(
  nextAdvanceMs: number,
  extra: Record<string, unknown> = {},
  nextOnOpen?: () => void,
) {
  clock = 1000;
  advanceMs = nextAdvanceMs;
  closeCalls = stopCalls = launches = 0;
  onOpen = nextOnOpen;
  try {
    const result = await runProcess(
      "fixture.exe",
      [],
      { ...base, ...extra },
      "win32",
      { supervision },
    );
    return { result, counts: { launches, closeCalls, stopCalls } };
  } catch (error) {
    return {
      error: (error as { code?: string }).code,
      counts: { launches, closeCalls, stopCalls },
    };
  }
}

const controller = new AbortController();
console.log(
  JSON.stringify({
    spent: await runCase(100),
    spentCapture: await runCase(150, {
      capture: { headBytes: 16, tailBytes: 16 },
    }),
    abort: await runCase(100, { signal: controller.signal }, () =>
      controller.abort(),
    ),
    normal: await runCase(50),
  }),
);
