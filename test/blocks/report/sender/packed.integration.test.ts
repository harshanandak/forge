import { expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openWindowsJob } from "../../../../src/adapters/process/windows-job.ts";
import { session } from "../../../adapters/process/report-handoff.fixture.ts";
import { packedReportFixture } from "../packed-fixtures.ts";
import {
  CLOSED_DAY,
  jsonLines,
  pidAlive,
  readSenderState,
  runSenderChild,
  seedSenderDevice,
  SENDER_SECRET,
  senderRun,
  senderWorkspace,
  waitFor,
} from "./sender-packed.fixture.ts";

setDefaultTimeout(30_000);
const windows = process.platform === "win32";
const closedText = new Date(CLOSED_DAY * 86_400_000).toISOString().slice(0, 10);
type LaunchResult = Record<string, unknown>;

test("packed_sender_outlives_parent_without_console_or_inherited_handles", async () => {
  using f = packedReportFixture();
  const w = senderWorkspace(f);
  const run = senderRun(f, w, "outlive", "ack");
  await seedSenderDevice(run.device, "ready");
  const pidFile = join(w.work, "sender Ω pid");
  const parent = spawnSync(
    w.spacedNode,
    [
      w.parent,
      w.spacedNode,
      w.entry,
      run.device,
      pathToFileURL(w.preload).href,
      pidFile,
    ],
    { encoding: "utf8", env: run.env, shell: false, windowsHide: true },
  );
  expect(parent.status, parent.stderr).toBe(0);
  const pid = Number(readFileSync(pidFile, "utf8"));
  await waitFor(
    () =>
      jsonLines(run.info).length === 1 && jsonLines(run.requests).length === 1,
  );
  expect(pidAlive(pid), "sender outlives parent").toBe(true);
  const info = jsonLines(run.info)[0]!;
  expect(info.argv).toEqual([run.device]);
  expect(info.ipc).toBe(false);
  if (!windows) {
    const observed = await session(pid);
    expect([observed.pid, observed.group, Number(observed.session)]).toEqual([
      pid,
      pid,
      pid,
    ]);
  }
  writeFileSync(run.release, "go");
  await waitFor(() => !pidAlive(pid));
  const after = await readSenderState(run.device);
  expect(after.sender?.value).toMatchObject({
    attempts: 1,
    code: "acknowledged",
  });
  expect(after.pendingDays).toEqual([]);
  const requests = jsonLines(run.requests);
  expect(requests[0]).toMatchObject({ day: closedText, method: "POST" });
  expect(
    JSON.stringify([info, requests, after, parent.stdout, parent.stderr]),
  ).not.toContain(SENDER_SECRET);
}, 30_000);

test("packed_sender_exits_within_eight_seconds_and_never_recurses", async () => {
  using f = packedReportFixture();
  const w = senderWorkspace(f);
  const stall = senderRun(f, w, "stall", "stall");
  await seedSenderDevice(stall.device, "ready");
  const stalled = await runSenderChild(w, stall);
  const events = jsonLines(stall.info);
  const preload = events.find((event) => event.event === "preload");
  const senderStart = events.find((event) => event.event === "senderStart");
  const postAbort = events.find((event) => event.event === "postAbort");
  const exit = events.find((event) => event.event === "exit");
  const at = (event: Record<string, unknown> | undefined) =>
    event === undefined ? null : Number(event.at);
  const span = (
    later: Record<string, unknown> | undefined,
    earlier: Record<string, unknown> | undefined,
  ) =>
    later === undefined || earlier === undefined
      ? null
      : at(later)! - at(earlier)!;
  console.log(
    JSON.stringify({
      diagnostic: "SENDER_PHASES",
      node: process.env.TEST_NODE ?? null,
      attempt: process.env.FORGE_SENDER_ATTEMPT ?? null,
      spawnAt: stalled.spawnAt,
      childTimeOrigin: preload?.timeOrigin ?? null,
      spawnToTimeOrigin:
        preload === undefined
          ? null
          : Number(preload.timeOrigin) - stalled.spawnAt,
      timeOriginToPreload:
        preload === undefined
          ? null
          : at(preload)! - Number(preload.timeOrigin),
      preloadToSenderStart: span(senderStart, preload),
      senderStartToAbort: span(postAbort, senderStart),
      abortToExit: span(exit, postAbort),
      exitToClose: exit === undefined ? null : stalled.closeAt - at(exit)!,
      totalElapsed: stalled.elapsed,
    }),
  );
  expect(stalled.code).toBe(0);
  expect(stalled.elapsed).toBeLessThan(8_000);
  expect(stalled.elapsed).toBeGreaterThan(4_500);
  expect(stalled.stdout + stalled.stderr).toBe("");
  expect(jsonLines(stall.requests)).toHaveLength(1);
  const stalledState = await readSenderState(stall.device);
  expect(stalledState.sender?.value).toMatchObject({
    attempts: 1,
    code: "network_error",
  });
  expect(stalledState.pendingDays).toEqual([CLOSED_DAY]);
  const suppressor = windows ? "do_not_track" : "DO_NOT_TRACK";
  const controls = [
    { label: "off", variant: "off", env: {} },
    { label: "dnt", variant: "ready", env: { [suppressor]: "1" } },
    { label: "debug", variant: "ready", env: { FORGE_REPORTS_DEBUG: "1" } },
    { label: "legacy", variant: "legacy", env: {} },
    { label: "stale", variant: "stale", env: {} },
  ] as const;
  for (const control of controls) {
    const run = senderRun(f, w, control.label, "ack", control.env);
    await seedSenderDevice(run.device, control.variant);
    writeFileSync(run.release, "go");
    const result = await runSenderChild(w, run);
    expect(result.code, control.label).toBe(0);
    expect(result.elapsed, control.label).toBeLessThan(8_000);
    expect(jsonLines(run.requests), control.label).toEqual([]);
  }
}, 30_000);

test("packed_sender_windows_is_disabled_even_in_parent_job", async () => {
  using f = packedReportFixture();
  const w = senderWorkspace(f);
  await seedSenderDevice(w.device("launcher"), "ready");
  const device = realpathSync.native(w.device("launcher"));
  const expectedSender = realpathSync.native(
    join(f.installed, "dist", "bin", "forge-report-sender.js"),
  );
  const expectedArgv = [expectedSender, device];
  const expectedEnv = windows
    ? {
        SystemRoot: "system-root-fixture",
        WINDIR: "windows-dir-fixture",
        DO_NOT_TRACK: "0",
      }
    : { LANG: "en_US.UTF-8", LC_ALL: "C", DO_NOT_TRACK: "0" };
  function check(result: LaunchResult) {
    expect(result.argv).toEqual(expectedArgv);
    expect(result.env).toEqual(expectedEnv);
    expect(result.started).toBe(!windows);
    expect(result.starts).toBe(windows ? 0 : 1);
  }
  const directFile = join(w.work, "launcher result.json");
  const direct = spawnSync(
    f.node,
    [w.launcher, w.launcherModule, device, directFile],
    { encoding: "utf8", env: { ...f.env }, windowsHide: true },
  );
  expect(direct.status, direct.stderr).toBe(0);
  check(JSON.parse(readFileSync(directFile, "utf8")) as LaunchResult);
  if (windows) {
    const job = openWindowsJob({ cleanupTimeoutMs: 5_000, pollIntervalMs: 10 });
    try {
      const resultFile = join(w.work, "launcher job result.json");
      const child = spawn(
        f.node,
        [w.launcher, w.launcherModule, device, resultFile],
        {
          env: { ...f.env },
          shell: false,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        },
      );
      job.attach(child.pid!);
      expect(job.members()).toContain(child.pid!);
      child.stdin.end();
      const code = await new Promise<number | null>((resolve) =>
        child.once("close", resolve),
      );
      expect(code).toBe(0);
      check(JSON.parse(readFileSync(resultFile, "utf8")) as LaunchResult);
    } finally {
      job.close();
    }
  }
}, 30_000);

test("packed_sender_includes_runtime_assets", () => {
  using f = packedReportFixture();
  for (const asset of [
    "dist/bin/forge-report-sender.js",
    "dist/src/assembly/report-sender.js",
    "dist/src/assembly/report-batch.js",
    "dist/src/blocks/report/export.js",
    "dist/field-reports/src/contract.js",
    "dist/field-reports/schemas/batch.json",
  ])
    expect(existsSync(join(f.installed, asset)), asset).toBe(true);
  const version = spawnSync(f.node, ["--version"], {
    encoding: "utf8",
    windowsHide: true,
  });
  expect(version.status, version.stderr).toBe(0);
  const match = /^v(\d+)\.(\d+)\.\d+/u.exec(version.stdout.trim());
  const major = Number(match?.[1]);
  const minor = Number(match?.[2]);
  expect(major === 24 ? minor >= 15 : major >= 26).toBe(true);
  const build = JSON.parse(
    readFileSync(join(f.installed, "dist", "build.json"), "utf8"),
  ) as { commit?: unknown };
  console.log(
    `packed_sender_assets platform=${process.platform} node=${version.stdout.trim()} tarball=${process.env.FORGE_PACKED_TARBALL ?? "packed"} commit=${String(build.commit)}`,
  );
  const ran = spawnSync(
    f.node,
    [
      join(f.installed, "dist", "bin", "forge-report-sender.js"),
      join(f.root, "missing-device"),
    ],
    { encoding: "utf8", env: { ...f.env }, windowsHide: true },
  );
  expect(ran.status, ran.stderr).toBe(0);
}, 30_000);
