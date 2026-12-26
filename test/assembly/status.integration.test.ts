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
import {
  dispatchLocalCommand,
  suppressStreamedEnvelope,
} from "../../src/assembly/command.ts";
import { createAssembly } from "../../src/assembly/index.ts";
import {
  PROJECT_MANIFEST,
  initProjectManifest,
} from "../../src/assembly/project-manifest.ts";
import { isStatusWatchCommand } from "../../src/assembly/status-command.ts";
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
    checkLocalStore: () => Promise.resolve(),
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

test("forge status reports config, local and bound cloud storage mode, and custom block readiness", async () => {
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
        status: "bound",
        origin: "https://forge.example",
        project: "demo",
      },
    });
  } finally {
    repo.close();
  }
});

test("forge status surfaces real errors when manifest, cloud binding, block check, or store cannot be read", async () => {
  const repo = tempRepo();
  try {
    mkdirSync(join(repo.root, ".forge"), { recursive: true });
    writeFileSync(join(repo.root, PROJECT_MANIFEST), "{not json");
    const badManifest = await readStatusSnapshot(
      makeHost(repo.root),
      new AbortController().signal,
    );
    expect(badManifest.initialized.manifest).toBe(true);
    expect(badManifest.initialized.error).toContain("not valid JSON");

    writeFileSync(
      join(repo.root, ".forge", "state.sqlite"),
      "not a valid sqlite db",
    );
    const badBinding = await readStatusSnapshot(
      makeHost(repo.root, {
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
      makeHost(repo.root, {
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
      makeHost(repo.root, {
        checkLocalStore: () =>
          Promise.reject(
            new ForgeFailure({
              code: "STORE_BUSY",
              message: "SQLITE_BUSY: database is locked",
              retry: "safe",
            }),
          ),
      }),
      new AbortController().signal,
    );
    expect(badStore.storage).toEqual({
      mode: "local",
      error: "SQLITE_BUSY: database is locked",
    });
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

test("forge status --watch shows an error after the first frame and exits non-zero", async () => {
  const repo = tempRepo();
  const written: string[] = [];
  const originalWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    written.push(
      typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"),
    );
    return true;
  }) as typeof process.stdout.write;
  try {
    const assembly = await createAssembly({
      root: repo.root,
      deviceRoot: join(repo.root, "device"),
      project: true,
      providers: { processPort: fakeProcess([]), env: {} },
    });
    try {
      const exitCode = await dispatchLocalCommand(
        ["status", "--watch", "--max-ticks", "2"],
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
      expect(output).toContain("second tick failed");
    } finally {
      await assembly.close();
    }
  } finally {
    process.stdout.write = originalWrite;
    repo.close();
  }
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
