import { expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssembly } from "../../src/assembly/index.ts";
import { initProjectManifest } from "../../src/assembly/project-manifest.ts";
import { isStatusWatchCommand } from "../../src/assembly/status-command.ts";
import {
  readStatusSnapshot,
  watchStatus,
  type StatusHost,
  type StatusSnapshot,
} from "../../src/assembly/status.ts";
import { foregroundRequired } from "../../src/contract/failure.ts";
import { fakeProcess } from "../adapters/process/fake-process.ts";

setDefaultTimeout(30_000);

function tempRepo(): { root: string; close: () => void } {
  const root = mkdtempSync(join(tmpdir(), "forge-status-"));
  return {
    root,
    close: () => rmSync(root, { recursive: true, force: true }),
  };
}

function makeHost(
  root: string,
  overrides: Partial<StatusHost> = {},
): StatusHost {
  return {
    manifestRoot: root,
    stateRoot: root,
    readConfig: () => ({
      configured: true,
      valid: true,
      problems: [],
      instances: [
        { name: "work", enabled: true, source: { builtin: "forge/work" } },
      ],
    }),
    cloudBinding: () => ({ kind: "unbound" }),
    reconcile: () =>
      Promise.resolve({
        ok: true,
        op: "block.reconcile",
        status: "OK",
        result: { ready: true, blocks: [] },
        warnings: [],
      }),
    acquireWork: () =>
      Promise.resolve({
        value: {
          list: () => [
            { value: { status: "open" } },
            { value: { status: "open" } },
            { value: { status: "closed" } },
          ],
        },
        close: () => Promise.resolve(),
      }),
    ...overrides,
  };
}

test("forge status is strictly read-only in an uninitialized directory and creates no files", async () => {
  const repo = tempRepo();
  const deviceRoot = join(repo.root, "missing-device");
  try {
    const assembly = await createAssembly({
      root: repo.root,
      deviceRoot,
      project: true,
      providers: { processPort: fakeProcess([]), env: {} },
    });
    try {
      const reply = await assembly.catalog.invoke({
        schemaVersion: "forge.invocation/1",
        op: "project.status",
        input: {},
        caller: "human",
        context: {
          actor: { id: "owner", kind: "human" },
          project: { id: repo.root },
        },
        requestId: "status-readonly",
      });
      expect(reply).toMatchObject({
        ok: true,
        op: "project.status",
        result: {
          initialized: { manifest: false, config: false },
          config: { valid: true, problemCount: 0, enabledBlocks: [] },
          storage: { mode: "uninitialized" },
          blocks: { ready: true, pendingCount: 0, pending: [] },
        },
      });
      expect(existsSync(join(repo.root, ".forge"))).toBe(false);
      expect(existsSync(deviceRoot)).toBe(false);
    } finally {
      await assembly.close();
    }
  } finally {
    repo.close();
  }
});

test("forge status reports config, storage mode, custom block readiness, and enabled block summary", async () => {
  const repo = tempRepo();
  try {
    mkdirSync(join(repo.root, ".forge"), { recursive: true });
    writeFileSync(join(repo.root, ".forge", "state.sqlite"), "");
    const manifest = initProjectManifest(repo.root, "demo");
    const snap = await readStatusSnapshot(
      makeHost(repo.root, {
        reconcile: () =>
          Promise.resolve({
            ok: true,
            op: "block.reconcile",
            status: "OK",
            result: {
              ready: false,
              blocks: [{ instance: "custom", status: "admission_required" }],
            },
            warnings: [],
          }),
      }),
      new AbortController().signal,
    );
    expect(snap).toEqual({
      initialized: {
        manifest: true,
        config: true,
        projectId: manifest.id,
        name: "demo",
      },
      config: { valid: true, problemCount: 0, enabledBlocks: ["work"] },
      storage: { mode: "local" },
      blocks: {
        ready: false,
        pendingCount: 1,
        pending: [{ name: "custom", status: "admission_required" }],
      },
      activity: { open: 2, closed: 1, total: 3 },
    });
    const cloudSnap = await readStatusSnapshot(
      makeHost(repo.root, {
        cloudBinding: () => ({
          kind: "bound",
          origin: "https://forge.example",
          project: "demo",
        }),
      }),
      new AbortController().signal,
    );
    expect(cloudSnap.storage).toEqual({
      mode: "cloud",
      remote: {
        status: "connected",
        origin: "https://forge.example",
        project: "demo",
      },
    });
    expect(cloudSnap.activity).toBeUndefined();
  } finally {
    repo.close();
  }
});

test("forge status --watch emits initial snapshot, emits again only when state changes, and exits cleanly on abort or maxTicks", async () => {
  const emitted: StatusSnapshot[] = [];
  const base: StatusSnapshot = {
    initialized: { manifest: false, config: true },
    config: { valid: true, problemCount: 0, enabledBlocks: ["work"] },
    storage: { mode: "uninitialized" },
    blocks: { ready: true, pendingCount: 0, pending: [] },
  };
  const changed: StatusSnapshot = {
    ...base,
    activity: { open: 1, closed: 0, total: 1 },
  };
  const snapshots = [base, base, changed, changed];
  let idx = 0;
  await watchStatus(() => Promise.resolve(snapshots[idx++] ?? changed), {
    intervalMs: 500,
    maxTicks: 4,
    listenSignals: false,
    emit: (frame) => emitted.push(frame),
    sleep: () => Promise.resolve(),
  });
  expect(emitted).toEqual([base, changed]);

  const controller = new AbortController();
  let ticks = 0;
  await watchStatus(
    () => {
      ticks += 1;
      return Promise.resolve(base);
    },
    {
      intervalMs: 60_000,
      listenSignals: false,
      signal: controller.signal,
      emit: () => {},
      sleep: (_ms, signal) => {
        controller.abort();
        expect(signal.aborted).toBe(true);
        return Promise.resolve();
      },
    },
  );
  expect(ticks).toBe(1);
});

test("forge status --watch stops cleanly on SIGINT and removes listeners", async () => {
  const beforeSigint = process.listenerCount("SIGINT");
  const beforeSigterm = process.listenerCount("SIGTERM");
  const emitted: StatusSnapshot[] = [];
  const snap: StatusSnapshot = {
    initialized: { manifest: false, config: false },
    config: { valid: true, problemCount: 0, enabledBlocks: [] },
    storage: { mode: "uninitialized" },
    blocks: { ready: true, pendingCount: 0, pending: [] },
  };
  const pending = watchStatus(() => Promise.resolve(snap), {
    intervalMs: 60_000,
    emit: (frame) => emitted.push(frame),
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(process.listenerCount("SIGINT")).toBe(beforeSigint + 1);
  process.emit("SIGINT", "SIGINT");
  await pending;
  expect(emitted).toHaveLength(1);
  expect(process.listenerCount("SIGINT")).toBe(beforeSigint);
  expect(process.listenerCount("SIGTERM")).toBe(beforeSigterm);
});

test("forge status --watch refuses non-foreground or MCP callers", async () => {
  const repo = tempRepo();
  try {
    const assembly = await createAssembly({
      root: repo.root,
      deviceRoot: join(repo.root, "device"),
      project: true,
      providers: { processPort: fakeProcess([]), env: {} },
    });
    try {
      for (const caller of ["agent", "human"] as const) {
        const refused = await assembly.catalog.invoke({
          schemaVersion: "forge.invocation/1",
          op: "project.status",
          input: { watch: true },
          caller,
          context: {
            actor: { id: "u1", kind: caller },
            project: { id: repo.root },
          },
          requestId: `watch-${caller}`,
        });
        expect(refused).toMatchObject({
          ok: false,
          error: { code: "UNAVAILABLE", message: foregroundRequired.message },
        });
      }
    } finally {
      await assembly.close();
    }
  } finally {
    repo.close();
  }
});

test("isStatusWatchCommand detects watch mode without matching other commands", () => {
  expect(isStatusWatchCommand(["status", "--watch"])).toBe(true);
  expect(isStatusWatchCommand(["--watch", "status"])).toBe(true);
  expect(isStatusWatchCommand(["project.status", "--watch=true"])).toBe(true);
  expect(isStatusWatchCommand(["status", "--watch=false"])).toBe(false);
  expect(isStatusWatchCommand(["status"])).toBe(false);
  expect(isStatusWatchCommand(["status", "--input", '{"watch":true}'])).toBe(
    true,
  );
  expect(isStatusWatchCommand(['--input={"watch":true}', "status"])).toBe(true);
  expect(isStatusWatchCommand(["status", "--input", '{"watch":false}'])).toBe(
    false,
  );
  expect(isStatusWatchCommand(["--", "status", "--watch"])).toBe(false);
  expect(isStatusWatchCommand(["issue", "create", "status", "--watch"])).toBe(
    false,
  );
});
