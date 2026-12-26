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
import {
  readStatusSnapshot,
  type StatusHost,
} from "../../src/assembly/status.ts";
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
