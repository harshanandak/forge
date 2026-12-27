import { expect, test } from "bun:test";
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
import {
  PROJECT_MANIFEST,
  initProjectManifest,
} from "../../src/assembly/project-manifest.ts";
import {
  readStatusSnapshot,
  type StatusHost,
} from "../../src/assembly/status.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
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
    fixture.close();
  }
}, 30_000);

test("status stays in the foreground with global options", async () => {
  const { isStatusCommand } = await import("../../src/assembly/up-command.ts");
  expect(isStatusCommand(["--project", "dir", "project", "status"])).toBe(true);
  expect(isStatusCommand(["project.status", "--watch"])).toBe(true);
  expect(isStatusCommand(["--input", "status", "other"])).toBe(false);
}, 5000);
