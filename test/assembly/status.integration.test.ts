import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import {
  dispatchLocalCommand,
  suppressStreamedEnvelope,
} from "../../src/assembly/command.ts";
import { createAssembly } from "../../src/assembly/index.ts";
import {
  PROJECT_MANIFEST,
  initProjectManifest,
} from "../../src/assembly/project-manifest.ts";
import {
  readStatusSnapshot,
  watchStatus,
  type StatusHost,
  type StatusSnapshot,
} from "../../src/assembly/status.ts";
import {
  ForgeFailure,
  foregroundRequired,
} from "../../src/contract/failure.ts";
import { fakeProcess } from "../adapters/process/fake-process.ts";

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
    checkLocalStore: () => Promise.resolve(),
    ...overrides,
  };
}

test("forge project status is strictly read-only in an uninitialized directory and creates no files", async () => {
  const fixture = tempRepo();
  const deviceRoot = join(fixture.root, "missing-device");
  try {
    const assembly = await createAssembly({
      root: fixture.root,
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
          project: { id: fixture.root },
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
      expect(existsSync(join(fixture.root, ".forge"))).toBe(false);
      expect(existsSync(deviceRoot)).toBe(false);
    } finally {
      await assembly.close();
    }
  } finally {
    fixture.close();
  }
}, 30_000);

test("forge project status reports config, local and bound cloud storage mode, and custom block readiness", async () => {
  const fixture = tempRepo();
  try {
    mkdirSync(join(fixture.root, ".forge"), { recursive: true });
    writeFileSync(join(fixture.root, ".forge", "state.sqlite"), "");
    const manifest = initProjectManifest(fixture.root, "demo");
    const snap = await readStatusSnapshot(
      makeHost(fixture.root, {
        reconcile: () =>
          Promise.resolve({
            ok: false,
            op: "block.reconcile",
            status: "INCOMPLETE",
            error: {
              code: "BLOCKS_NOT_READY",
              message: "Some blocks are not ready.",
              retry: "never",
            },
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
    });
    const cloudSnap = await readStatusSnapshot(
      makeHost(fixture.root, {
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
        status: "bound",
        origin: "https://forge.example",
        project: "demo",
      },
    });
  } finally {
    fixture.close();
  }
}, 30_000);

test("forge project status surfaces real errors when manifest, cloud binding, block check, or store cannot be read", async () => {
  const fixture = tempRepo();
  try {
    mkdirSync(join(fixture.root, ".forge"), { recursive: true });
    writeFileSync(join(fixture.root, PROJECT_MANIFEST), "{not json");
    const badManifest = await readStatusSnapshot(
      makeHost(fixture.root),
      new AbortController().signal,
    );
    expect(badManifest.initialized.manifest).toBe(true);
    expect(badManifest.initialized.error).toContain("not valid JSON");

    writeFileSync(
      join(fixture.root, ".forge", "state.sqlite"),
      "not a valid sqlite db",
    );
    const badBinding = await readStatusSnapshot(
      makeHost(fixture.root, {
        cloudBinding: () => {
          throw new ForgeFailure({
            code: "INPUT_CONFLICT",
            message: "binding disagrees with manifest",
            retry: "never",
          });
        },
      }),
      new AbortController().signal,
    );
    expect(badBinding.storage).toEqual({
      mode: "uninitialized",
      remote: {
        status: "error",
        error: "binding disagrees with manifest",
      },
    });

    const badBlocks = await readStatusSnapshot(
      makeHost(fixture.root, {
        reconcile: () =>
          Promise.resolve({
            ok: false,
            op: "block.reconcile",
            status: "FAIL",
            error: {
              code: "UNAVAILABLE",
              message: "trust database unreadable",
              retry: "never",
            },
            warnings: [],
          }),
      }),
      new AbortController().signal,
    );
    expect(badBlocks.blocks).toEqual({
      ready: false,
      pendingCount: 0,
      pending: [],
      error: "trust database unreadable",
    });

    const badStore = await readStatusSnapshot(
      makeHost(fixture.root, {
        checkLocalStore: () =>
          Promise.reject(
            new ForgeFailure({
              code: "STORE_BUSY",
              message: `SQLITE_BUSY: database is locked at ${fixture.root}/private folder/state.sqlite`,
              retry: "safe",
            }),
          ),
      }),
      new AbortController().signal,
    );
    expect(badStore.storage).toEqual({
      mode: "local",
      error: "SQLITE_BUSY: database is locked at [redacted]",
    });
  } finally {
    fixture.close();
  }
}, 30_000);

test("forge project status --watch emits initial snapshot, emits again only when state changes, and exits cleanly on abort or maxTicks", async () => {
  const emitted: StatusSnapshot[] = [];
  const base: StatusSnapshot = {
    initialized: { manifest: false, config: true },
    config: { valid: true, problemCount: 0, enabledBlocks: ["work"] },
    storage: { mode: "uninitialized" },
    blocks: { ready: true, pendingCount: 0, pending: [] },
  };
  const changed: StatusSnapshot = {
    ...base,
    blocks: {
      ready: false,
      pendingCount: 1,
      pending: [{ name: "x", status: "invalid" }],
    },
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
}, 30_000);

test("forge project status --watch stops cleanly on SIGINT and removes listeners", async () => {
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
}, 30_000);

test("forge project status --watch shows an error after the first frame and exits non-zero", async () => {
  const fixture = tempRepo();
  const written: string[] = [];
  const originalWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk: string | Uint8Array) => {
    written.push(
      typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"),
    );
    return true;
  };
  try {
    const assembly = await createAssembly({
      root: fixture.root,
      deviceRoot: join(fixture.root, "device"),
      project: true,
      providers: { processPort: fakeProcess([]), env: {} },
    });
    try {
      const exitCode = await dispatchLocalCommand(
        ["project", "status", "--watch", "--max-ticks", "2"],
        assembly,
        {
          ...assembly.catalog,
          invoke: async () => {
            const first: StatusSnapshot = {
              initialized: { manifest: false, config: false },
              config: { valid: true, problemCount: 0, enabledBlocks: [] },
              storage: { mode: "uninitialized" },
              blocks: { ready: true, pendingCount: 0, pending: [] },
            };
            let ticks = 0;
            await watchStatus(
              () => {
                ticks += 1;
                if (ticks === 2)
                  return Promise.reject(new Error("second tick failed"));
                return Promise.resolve(first);
              },
              {
                intervalMs: 500,
                maxTicks: 2,
                listenSignals: false,
                emit: (frame) => {
                  process.stdout.write(`${JSON.stringify(frame)}\n`);
                },
                sleep: () => Promise.resolve(),
              },
            );
            suppressStreamedEnvelope();
            return {
              ok: true,
              op: "project.status",
              status: "OK",
              result: first,
              warnings: [],
            };
          },
        },
      );
      expect(exitCode).not.toBe(0);
      const output = written.join("");
      expect(output).toContain('"mode":"uninitialized"');
      expect(output).not.toContain("second tick failed");
      expect(JSON.parse(output.trim().split("\n")[1]!)).toMatchObject({
        ok: false,
        status: "FAIL",
        error: { code: "INTERNAL" },
      });
    } finally {
      await assembly.close();
    }
  } finally {
    process.stdout.write = originalWrite;
    fixture.close();
  }
}, 30_000);

test("forge project status --watch refuses non-foreground or MCP callers", async () => {
  const fixture = tempRepo();
  try {
    const assembly = await createAssembly({
      root: fixture.root,
      deviceRoot: join(fixture.root, "device"),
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
            project: { id: fixture.root },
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
    fixture.close();
  }
}, 30_000);

test("status stays in the foreground with global options", async () => {
  const { isStatusCommand } = await import("../../src/assembly/up-command.ts");
  expect(isStatusCommand(["--project", "dir", "project", "status"])).toBe(true);
  expect(isStatusCommand(["project.status", "--watch"])).toBe(true);
  expect(isStatusCommand(["--input", "status", "other"])).toBe(false);
}, 5000);

for (const harness of ["local-cli", "codex"]) {
  test(`project status --watch refuses ${harness === "codex" ? "terminal" : "piped"} CLI input for ${harness}`, () => {
    const fixture = tempRepo();
    try {
      const reply = spawnSync(
        "node",
        [
          ...(harness === "codex"
            ? ["--import", "data:text/javascript,process.stdin.isTTY=true"]
            : []),
          resolve("bin/forge.ts"),
          "project",
          "status",
          "--watch",
          "--max-ticks",
          "1",
        ],
        {
          cwd: fixture.root,
          windowsHide: true,
          timeout: 15000,
          encoding: "utf8",
          env: {
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            FORGE_DEVICE_ROOT: join(fixture.root, "device"),
            FORGE_HARNESS: harness,
          },
        },
      );
      expect(JSON.parse(reply.stdout)).toMatchObject({
        ok: false,
        error: {
          code: "UNAVAILABLE",
          message:
            "project status --watch requires a human at an interactive terminal. Omit --watch for a single snapshot.",
        },
      });
      expect(reply.status).toBe(1);
    } finally {
      fixture.close();
    }
  }, 30000);
}
