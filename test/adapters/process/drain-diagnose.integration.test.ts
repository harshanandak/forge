import { Database } from "bun:sqlite";
import { test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planSpawn } from "../../../src/adapters/process/plan.ts";
import { openWindowsJob } from "../../../src/adapters/process/windows-job.ts";
import {
  launchCapturedWith,
  stopCaptured,
  type CapturedLaunch,
} from "../../../src/adapters/process/windows-launch-stdio.ts";

const timing = {
  cleanupTimeoutMs: 5000,
  pollIntervalMs: 25,
  drainTimeoutMs: 250,
};

async function diagnose(
  cwd: string,
  tool: string,
  args: string[],
  iteration: number,
) {
  const env = { SystemRoot: process.env.SystemRoot ?? "C:/Windows" };
  const file = join(env.SystemRoot, "System32", tool);
  const start = performance.now();
  const ms = () => Math.round(performance.now() - start);
  const streams: Record<
    "stdout" | "stderr",
    { ms: number; event: string; value: number | string | undefined }[]
  > = { stdout: [], stderr: [] };
  const record = (
    stream: keyof typeof streams,
    event: string,
    value?: number | string,
  ) => {
    streams[stream].push({ ms: ms(), event, value });
  };
  const job = openWindowsJob(timing);
  let launch: CapturedLaunch | undefined;
  try {
    launch = await launchCapturedWith(
      planSpawn(file, args, env, "win32"),
      job,
      {
        cwd,
        env,
        pollIntervalMs: timing.pollIntervalMs,
        onStdout: (chunk) => record("stdout", "bytes", chunk.length),
        onStderr: (chunk) => record("stderr", "bytes", chunk.length),
      },
      {
        observeOutput(stream, socket) {
          record(stream, "accepted");
          socket.once("end", () => record(stream, "end"));
          socket.once("close", () => record(stream, "close"));
          socket.on("error", (error: NodeJS.ErrnoException) =>
            record(stream, "error", error.code ?? error.name),
          );
          return (restBytes) => {
            record(stream, "nonce");
            record(stream, "restBytes", restBytes);
          };
        },
      },
    );
    const code = await launch.exited;
    const exitedMs = ms();
    const result = await stopCaptured(launch, job, {
      commandExited: true,
      drainTimeoutMs: timing.drainTimeoutMs,
    });
    if (!result.pipesClosed) {
      const deadlineMs = ms();
      const active = job.activeCount();
      const late: string[] = [];
      const closedBefore = new Set(
        Object.entries(streams)
          .filter(([, events]) => events.some((e) => e.event === "close"))
          .map(([name]) => name),
      );
      await Bun.sleep(5000);
      for (const [name, events] of Object.entries(streams))
        if (!closedBefore.has(name) && events.some((e) => e.event === "close"))
          late.push(name);
      console.error(
        JSON.stringify({
          tool,
          iteration,
          code,
          exitedMs,
          deadlineMs,
          active,
          afterMs: ms(),
          activeAfter: job.activeCount(),
          lateClose: late,
          streams,
        }),
      );
      throw new Error("Output did not drain");
    }
    if (code !== 0) throw new Error(`${tool} exited with ${code}`);
  } finally {
    launch?.dispose();
    job.close();
  }
}

test.skipIf(process.platform !== "win32")(
  "[integration] Windows ACL tools drain after exit with SQLite open",
  async () => {
    const cwd = mkdtempSync(join(tmpdir(), "forge-drain-"));
    try {
      const db = new Database(join(cwd, "store.db"));
      try {
        db.run("CREATE TABLE activity (iteration INTEGER)");
        const until = performance.now() + 100_000;
        let count = 0;
        while (performance.now() < until) {
          db.run("INSERT INTO activity VALUES (?)", [count]);
          if (count % 2 === 0)
            await diagnose(
              cwd,
              "whoami.exe",
              ["/user", "/fo", "csv", "/nh"],
              count,
            );
          else
            await diagnose(
              cwd,
              "icacls.exe",
              [cwd, "/save", join(cwd, "saved")],
              count,
            );
          count++;
        }
        console.log("Drained ACL launches", count);
      } finally {
        db.close();
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  120_000,
);
