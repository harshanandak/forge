import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  clearDaemonLaunchMarker,
  DAEMON_LAUNCH_WINDOW_MS,
  daemonLaunchMarkerPath,
} from "../../src/assembly/daemon-files.ts";
import { launchDaemon } from "../../src/assembly/daemon-launch.ts";
import {
  daemonDeviceRoot,
  daemonEndpoint,
} from "../../src/assembly/daemon-protocol.ts";
import type { ProcessHandoffPort } from "../../src/ports/process-handoff.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "forge-daemon-launch-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const device = join(root, "device");
  mkdirSync(device, { mode: 0o700 });
  if (process.platform !== "win32") chmodSync(device, 0o700);
  const starts: number[] = [];
  const handoff: ProcessHandoffPort = {
    start: () => {
      starts.push(starts.length);
      return Promise.resolve();
    },
  };
  const keyPath = daemonEndpoint(device).keyPath;
  return {
    root,
    env: { FORGE_DEVICE_ROOT: device },
    handoff,
    starts,
    keyPath,
    markerPath: daemonLaunchMarkerPath(keyPath),
  };
}

test("a relative device root reaches the daemon resolved against the caller's folder", async () => {
  cleanups.push(() =>
    rmSync(resolve("relative"), { recursive: true, force: true }),
  );
  const launched: { cwd: unknown; root: string | undefined }[] = [];
  const started = await launchDaemon(
    { FORGE_DEVICE_ROOT: join("relative", "device") },
    {
      start(_executable, _argv, options) {
        launched.push({
          cwd: options.cwd,
          root: options.env?.FORGE_DEVICE_ROOT,
        });
        return Promise.resolve();
      },
    },
  );
  expect(started).toBe(true);
  const root = resolve("relative", "device");
  expect(launched).toEqual([{ cwd: homedir(), root }]);
  expect(isAbsolute(root)).toBe(true);
  expect(
    daemonEndpoint(daemonDeviceRoot({ FORGE_DEVICE_ROOT: root }), "b"),
  ).toEqual(
    daemonEndpoint(
      daemonDeviceRoot({ FORGE_DEVICE_ROOT: join("relative", "device") }),
      "b",
    ),
  );
}, 30_000);

test("a daemon that never reaches listening lets two later calls launch at most one process", async () => {
  const f = fixture();
  expect(await launchDaemon(f.env, f.handoff)).toBe(true);
  expect(await launchDaemon(f.env, f.handoff)).toBe(false);
  expect(f.starts).toHaveLength(1);
}, 30_000);

test("a first call with no device root yet launches once and the next call inside the window does not launch", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-daemon-launch-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const device = join(root, "device");
  const starts: number[] = [];
  const handoff: ProcessHandoffPort = {
    start: () => {
      starts.push(starts.length);
      return Promise.resolve();
    },
  };
  const env = { FORGE_DEVICE_ROOT: device };
  expect(existsSync(device)).toBe(false);
  expect(await launchDaemon(env, handoff)).toBe(true);
  expect(lstatSync(device).isDirectory()).toBe(true);
  expect(await launchDaemon(env, handoff)).toBe(false);
  expect(starts).toHaveLength(1);
}, 30_000);

test("a first call with a deeply missing device root launches once and the next call inside the window does not launch", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-daemon-launch-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const device = join(root, "a", "b", "device");
  const starts: number[] = [];
  const handoff: ProcessHandoffPort = {
    start: () => {
      starts.push(starts.length);
      return Promise.resolve();
    },
  };
  const env = { FORGE_DEVICE_ROOT: device };
  expect(await launchDaemon(env, handoff)).toBe(true);
  expect(lstatSync(device).isDirectory()).toBe(true);
  expect(await launchDaemon(env, handoff)).toBe(false);
  expect(starts).toHaveLength(1);
}, 30_000);

test("simultaneous callers share one launch while the daemon never reaches listening", async () => {
  const f = fixture();
  const outcomes = await Promise.all([
    launchDaemon(f.env, f.handoff),
    launchDaemon(f.env, f.handoff),
  ]);
  expect(outcomes.filter((outcome) => outcome)).toEqual([true]);
  expect(f.starts).toHaveLength(1);
}, 30_000);

test.skipIf(process.platform === "win32")(
  "a device root permission failure is remembered inside the window",
  async () => {
    const f = fixture();
    chmodSync(f.env.FORGE_DEVICE_ROOT, 0o755);
    expect(await launchDaemon(f.env, f.handoff)).toBe(true);
    expect(await launchDaemon(f.env, f.handoff)).toBe(false);
    expect(f.starts).toHaveLength(1);
  },
  30_000,
);

test("a launch marker that cannot be written skips the launch without breaking the call", async () => {
  const f = fixture();
  mkdirSync(f.markerPath);
  expect(await launchDaemon(f.env, f.handoff)).toBe(false);
  expect(f.starts).toHaveLength(0);
}, 30_000);

test("an expired launch marker allows a new launch", async () => {
  const f = fixture();
  expect(await launchDaemon(f.env, f.handoff)).toBe(true);
  const expired = new Date(Date.now() - DAEMON_LAUNCH_WINDOW_MS - 1_000);
  utimesSync(f.markerPath, expired, expired);
  expect(await launchDaemon(f.env, f.handoff)).toBe(true);
  expect(f.starts).toHaveLength(2);
}, 30_000);

test("a future-dated launch marker expires instead of blocking beyond the window", async () => {
  const f = fixture();
  expect(await launchDaemon(f.env, f.handoff)).toBe(true);
  const future = new Date(Date.now() + DAEMON_LAUNCH_WINDOW_MS * 2);
  utimesSync(f.markerPath, future, future);
  expect(await launchDaemon(f.env, f.handoff)).toBe(true);
  expect(f.starts).toHaveLength(2);
}, 30_000);

test.skipIf(process.platform === "win32")(
  "launch marker creation never follows a symlink",
  async () => {
    const f = fixture();
    const target = join(f.root, "target");
    writeFileSync(target, "target");
    symlinkSync(target, f.markerPath, "file");
    expect(await launchDaemon(f.env, f.handoff)).toBe(true);
    const marker = lstatSync(f.markerPath);
    expect(readFileSync(target, "utf8")).toBe("target");
    expect(marker.isSymbolicLink()).toBe(false);
    expect(marker.isFile()).toBe(true);
    expect(marker.mode & 0o777).toBe(0o600);
    expect(f.starts).toHaveLength(1);
  },
  30_000,
);

test("a daemon that accepted and then idled out is relaunched at once", async () => {
  const f = fixture();
  expect(await launchDaemon(f.env, f.handoff)).toBe(true);
  expect(existsSync(f.markerPath)).toBe(true);
  clearDaemonLaunchMarker(f.keyPath);
  expect(existsSync(f.markerPath)).toBe(false);
  expect(await launchDaemon(f.env, f.handoff)).toBe(true);
  expect(f.starts).toHaveLength(2);
}, 30_000);
