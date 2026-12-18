import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  recordAndLaunch,
  releaseAndRecord,
  type session,
  waitForSignal,
} from "./report-handoff.fixture.ts";

const fixture = join(import.meta.dirname, "report-handoff.fixture.ts");

function run(root: string, mode: string, argv: readonly string[] = []) {
  const child = spawnSync(process.execPath, [fixture, mode, root, ...argv], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    timeout: 5_000,
  });
  if (child.error) throw child.error;
  return { stdout: child.stdout, stderr: child.stderr, exit: child.status };
}

test("handoff_spawn_failures_preserve_primary_reply", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-handoff-"));
  try {
    const healthy = run(root, "healthy");
    expect(JSON.parse(healthy.stdout)).toMatchObject({
      op: "report.create",
      result: { count: 1 },
      warnings: [],
    });
    expect(healthy).toMatchObject({ exit: 0, stderr: "" });
    for (const mode of ["healthy", "throw", "error", "cancel"]) {
      const reply = mode === "healthy" ? healthy : run(root, mode);
      expect(reply).toEqual(healthy);
      expect(JSON.parse(readFileSync(join(root, mode), "utf8"))).toEqual({
        reports: 1,
        starts: mode === "cancel" ? 0 : 1,
        unrefs: mode === "healthy" ? 1 : 0,
        rejected: mode !== "healthy",
      });
    }
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}, 25_000);

test("handoff_release_write_failure_handles_later_marker_rejection", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-handoff-"));
  try {
    expect(run(root, "release-failure")).toEqual({
      exit: 0,
      stderr: "",
      stdout: "",
    });
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}, 5_000);

test("handoff_does_not_start_the_child_while_the_parent_record_is_pending", async () => {
  const parentRecord = Promise.withResolvers<void>();
  const events: string[] = [];
  const parent = recordAndLaunch(
    async () => {
      await parentRecord.promise;
      events.push("recorded");
    },
    () => {
      events.push("launched");
      return Promise.resolve();
    },
  );
  const whileRecording = [...events];
  parentRecord.resolve();
  await parent;
  expect(whileRecording).toEqual([]);
  expect(events).toEqual(["recorded", "launched"]);
}, 5_000);

test.skipIf(process.platform === "win32")(
  "handoff_fixture_outlives_parent_with_exact_argv",
  async () => {
    const root = mkdtempSync("/tmp/forge-handoff-");
    const connected = Promise.withResolvers<Socket>();
    let child: Socket | undefined;
    const server = createServer((socket) => {
      child = socket;
      connected.resolve(socket);
    });
    try {
      server.listen(join(root, "control"));
      await once(server, "listening");
      const argv = ["with spaces", "café 例", "$HOME; | & * ' \""];
      const parent = run(root, "parent", argv);
      expect(parent).toMatchObject({ exit: 0, stderr: "" });
      const signal = AbortSignal.timeout(5_000);
      signal.addEventListener(
        "abort",
        () => connected.reject(new Error("Missing detached child")),
        { once: true },
      );
      const socket = await connected.promise;
      expect(existsSync(join(root, "marker"))).toBe(false);
      await releaseAndRecord(waitForSignal(socket, "M", signal), () => {
        socket.write("R");
      });
      type ProcessSession = Awaited<ReturnType<typeof session>>;
      const before = JSON.parse(parent.stdout) as ProcessSession;
      const after = JSON.parse(
        readFileSync(join(root, "marker"), "utf8"),
      ) as ProcessSession;
      expect(after).toMatchObject({
        argv,
        stdio: [true, true, true],
        group: after.pid,
      });
      expect(after.group).not.toBe(before.group);
      expect(typeof after.session).toBe("string");
      expect(after.session).not.toBe(before.session);
    } finally {
      child?.destroy();
      server.close();
      rmSync(root, { force: true, recursive: true });
    }
  },
  12_000,
);
