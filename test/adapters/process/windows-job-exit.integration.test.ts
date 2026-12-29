// [integration] A killed process counts as exited only once its process object is signaled.
import { expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  openWindowsJob,
  waitForExit,
  windowsProcessStartTime,
} from "../../../src/adapters/process/windows-job.ts";

const windows = process.platform === "win32";

// The guard reads a file default, not the timeout after a skipIf call; the test also passes its own.
setDefaultTimeout(30_000);

test.skipIf(!windows)(
  "waitForExit signals for a job-killed process and names one that is still running",
  async () => {
    const job = openWindowsJob({ cleanupTimeoutMs: 5_000, pollIntervalMs: 10 });
    const child = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      {
        stdio: "ignore",
        windowsHide: true,
      },
    );
    const pid = child.pid!;
    try {
      job.attach(pid);
      const target = { pid, started: windowsProcessStartTime(pid) };
      expect(target.started).toBeDefined();
      // Still running: the deadline passes and the error names the pid.
      await expect(waitForExit([target], { deadlineMs: 150 })).rejects.toThrow(
        `still running 150 ms after their job ended: ${pid}.`,
      );
      await job.stop();
      // Node may close its handle to the dead child first, so Windows can already have destroyed
      // the process object: "gone" and "signaled" both mean it exited. "running" would not.
      const exited = await waitForExit([target], { deadlineMs: 5_000 });
      expect(exited).toHaveLength(1);
      expect(exited[0]?.pid).toBe(pid);
      expect(["signaled", "gone"]).toContain(exited[0]!.state);
    } finally {
      child.kill();
      job.close();
    }
  },
  30_000,
);

test.skipIf(!windows)(
  "a stopped job has released the working directory of every process it ended",
  async () => {
    for (let round = 0; round < 5; round += 1) {
      const cwd = mkdtempSync(join(tmpdir(), "forge-job-cwd-"));
      const job = openWindowsJob({
        cleanupTimeoutMs: 5_000,
        pollIntervalMs: 10,
      });
      const child = spawn(
        process.execPath,
        ["-e", "console.log('up'); setInterval(() => {}, 1000)"],
        { cwd, stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
      );
      try {
        job.attach(child.pid!);
        await new Promise((resolve) => child.stdout.once("data", resolve));
        await job.stop();
        rmdirSync(cwd);
      } finally {
        child.kill();
        job.close();
      }
    }
  },
  30_000,
);
