import { join } from "node:path";
import { planSpawn } from "../../../src/adapters/process/plan.ts";
import { openWindowsJob } from "../../../src/adapters/process/windows-job.ts";
import {
  launchCaptured,
  stopCaptured,
} from "../../../src/adapters/process/windows-launch-stdio.ts";

const root = process.env.SystemRoot ?? "C:\\Windows";
const env = { SystemRoot: root };
const job = openWindowsJob({ cleanupTimeoutMs: 5000, pollIntervalMs: 25 });
const output = Promise.withResolvers<void>();
let bytes = 0;
const launch = await launchCaptured(
  planSpawn(join(root, "System32", "whoami.exe"), [], env, "win32"),
  job,
  {
    cwd: root,
    env,
    pollIntervalMs: 25,
    onStdout: (chunk) => {
      bytes += chunk.length;
      if (chunk.includes(10)) output.resolve();
    },
    onStderr: () => {},
  },
);
try {
  const early = process.argv[2] === "early";
  if (!early) await output.promise;
  const deadline = performance.now() + 5000;
  const cell = new Int32Array(new SharedArrayBuffer(4));
  while (job.activeCount() > 0) {
    if (performance.now() > deadline) throw new Error("whoami did not exit");
    Atomics.wait(cell, 0, 0, 1);
  }
  if (!early) await new Promise<void>((resolve) => setImmediate(resolve));
  const stopping = stopCaptured(launch, job, {
    commandExited: true,
    drainTimeoutMs: 250,
  });
  await Promise.resolve();
  const before = bytes;
  Atomics.wait(cell, 0, 0, 400);
  const { pipesClosed } = await stopping;
  await launch.drained;
  console.log(
    JSON.stringify({ before, bytes, pipesClosed, exit: await launch.exited }),
  );
} finally {
  launch.dispose();
  job.close();
}
