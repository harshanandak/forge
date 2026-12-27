import { expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSqliteStore } from "../../src/adapters/store-sqlite/index.ts";
import {
  createAsyncLevels,
  openLevels,
  requireRegisteredStore,
} from "../../src/assembly/levels.ts";
import { LocalState } from "../../src/assembly/state.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { loadEntry, memoryState } from "../blocks/memory/lib.ts";

const actor = { kind: "human" as const, id: "test" };
const oldId = "0123456789abcdef";
const registry = "forge/core-projects";

function denySavedPath(denied: string, touched: string[] = []) {
  const native = realpathSync.native;
  return spyOn(realpathSync, "native").mockImplementation(
    new Proxy(native, {
      apply(target, receiver, args: Parameters<typeof native>) {
        touched.push(String(args[0]));
        if (String(args[0]) === denied)
          throw Object.assign(new Error("denied"), { code: "EACCES" });
        return Reflect.apply<
          unknown,
          Parameters<typeof native>,
          ReturnType<typeof native>
        >(target, receiver, args);
      },
    }),
  );
}

async function fixture(onDisk = false) {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), "forge-registry-")),
  );
  const memory = () => new LocalState(":memory:", createSqliteStore(root));
  const device = memory();
  const owner = (await device.open(true))!;
  const path = join(root, ".forge", "state.sqlite");
  const project = onDisk ? new LocalState(path) : memory();
  const open = (
    stateRoot: string,
    requestId = "test",
    options: LevelsOptions = {},
  ) =>
    openLevels({
      root: stateRoot,
      stateRoot,
      projectState: project,
      deviceState: device,
      namespace: "forge/test",
      actor,
      servesProject: true,
      caller: "human",
      write: true,
      requestId,
      ...options,
    });
  return {
    root,
    device,
    owner,
    project,
    path,
    open,
    async close() {
      await project.close();
      await device.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

type LevelsOptions = { write?: boolean; checking?: () => void };
const projectCases = ["mismatch", "blocked", "missing", "reader"] as const;
test.each(projectCases)(
  "project checks: %s",
  async (mode) => {
    const f = await fixture(mode === "missing");
    const acquired = spyOn(f.project, "acquire");
    const failure = new ForgeFailure({
      code: "UNAVAILABLE",
      message: "project write refused",
      retry: "never",
    });
    const checking = () => {
      if (mode === "blocked") throw failure;
    };
    const options = {
      write: false,
      ...(mode === "reader" ? {} : { checking }),
    };
    const opened = f.open(f.root, "test", options);
    try {
      if (mode === "blocked") {
        const result = await opened.levels
          .project()
          .catch((error: unknown) => error);
        expect(result).toBe(failure);
        expect(acquired.mock.calls).toEqual([]);
        return;
      }
      if (mode === "missing") {
        expect(await opened.levels.project()).toBeUndefined();
        expect(existsSync(f.path)).toBe(false);
        expect(await f.project.open(false)).toBeUndefined();
        expect(f.owner.list(registry)).toEqual([]);
        return;
      }
      mkdirSync(join(f.root, ".forge"));
      const manifestId = "5b0f3c1e-2a4d-4e8f-9a6b-7c1d2e3f4a5b";
      const projectId = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
      const manifest = JSON.stringify({ schema: 1, id: manifestId });
      writeFileSync(join(f.root, ".forge", "project.json"), manifest);
      const owner = (await f.project.open(true))!;
      const identity = { id: oldId, projectId };
      owner.put("forge/core-project", "identity", identity, actor, {
        expectRevision: 0,
      });
      const result = opened.levels.project();
      if (mode === "mismatch")
        await expect(result).rejects.toMatchObject({
          error: { code: "PROJECT_ID_CONFLICT" },
        });
      else
        expect(await result).toMatchObject({
          identity: { id: oldId },
          projectId,
        });
    } finally {
      acquired.mockRestore();
      await opened.close();
      await f.close();
    }
  },
  30_000,
);

test("two first project writes with overlapping registry reads both succeed", async () => {
  const f = await fixture();
  const first = f.open(f.root, "first");
  const second = f.open(f.root, "second");
  const entry = loadEntry("memory");
  const state = memoryState();
  const add = (opened: typeof first, text: string) =>
    entry["memory.add"]!({
      input: { text, level: "project" },
      services: { state, levels: opened.levels },
    });
  const get = f.owner.get.bind(f.owner);
  // Hold the second writer's absent read across the first writer's commit.
  const before = f.owner.list(registry);
  expect(before).toEqual([]);
  let reads: ReturnType<typeof spyOn<typeof f.owner, "get">> | undefined;
  try {
    const a = (await add(first, "first note")) as { id: string };
    reads = spyOn(f.owner, "get")
      .mockImplementation(get)
      .mockImplementationOnce((namespace, key) => {
        expect(namespace).toBe(registry);
        expect(key).toStartWith("project/");
        expect(get(namespace, key)?.revision).toBe(1);
        return before.find((record) => record.key === key);
      });
    const b = (await add(second, "second note")) as { id: string };
    reads.mockRestore();
    expect(a.id).not.toBe(b.id);
    expect(f.owner.list(registry)).toHaveLength(1);
    expect(f.owner.list(registry)[0]?.revision).toBe(1);
    const project = await first.levels.project();
    expect(
      project?.state
        .list("note/")
        .map((record) => (record.value as { text: string }).text),
    ).toEqual(["first note", "second note"]);
  } finally {
    reads?.mockRestore();
    await first.close();
    await second.close();
    await f.close();
  }
}, 30_000);

test("registration preserves a different winner and propagates other store failures", async () => {
  for (const kind of ["different winner", "store failure"] as const) {
    const f = await fixture();
    const opened = f.open(f.root);
    const put = f.owner.put.bind(f.owner);
    const failure = new ForgeFailure({
      code: "UNAVAILABLE",
      message: "injected store failure",
      retry: "never",
    });
    const writes = spyOn(f.owner, "put")
      .mockImplementation(put)
      .mockImplementationOnce((namespace, key, value, actor, options) => {
        if (kind === "store failure") throw failure;
        put(namespace, key, { name: "other", root: f.root }, actor, options);
        return put(namespace, key, value, actor, options);
      });
    try {
      if (kind === "store failure")
        await expect(opened.levels.project()).rejects.toBe(failure);
      else {
        await expect(opened.levels.project()).rejects.toMatchObject({
          error: { code: "REVISION_CONFLICT" },
        });
        expect(f.owner.list(registry)[0]?.value).toEqual({
          name: "other",
          root: f.root,
        });
      }
    } finally {
      writes.mockRestore();
      await opened.close();
      await f.close();
    }
  }
}, 30_000);

test("a fresh database never adopts a stale location's identity after the old project moved", async () => {
  const f = await fixture();
  const a = join(f.root, "a"),
    b = join(f.root, "b");
  mkdirSync(a);
  mkdirSync(b);
  // A still has stale evidence while the old database now lives at B.
  f.owner.put(registry, `project/${oldId}`, { name: "old", root: a }, actor, {
    expectRevision: 0,
  });
  const opened = f.open(a);
  try {
    const fresh = await opened.levels.project();
    expect(fresh).toBeDefined();
    expect(fresh?.identity.id).not.toBe(oldId);
    expect(f.owner.get(registry, `project/${oldId}`)?.value).toEqual({
      name: "old",
      root: a,
    });
  } finally {
    await opened.close();
    await f.close();
  }
}, 30_000);

test("unrelated inaccessible and malformed saved paths cannot block reads or first writes", async () => {
  const f = await fixture();
  const denied = join(f.root, "denied");
  f.owner.put(
    registry,
    `project/${oldId}`,
    { name: "other", root: denied },
    actor,
    { expectRevision: 0 },
  );
  f.owner.put(registry, "project/bad", { name: "bad", root: "\0" }, actor, {
    expectRevision: 0,
  });
  const touched: string[] = [];
  const spy = denySavedPath(denied, touched);
  const opened = f.open(f.root);
  try {
    await requireRegisteredStore(f.device, f.root);
    expect(await opened.levels.project()).toBeDefined();
    expect(touched).not.toContain(denied);
  } finally {
    spy.mockRestore();
    await opened.close();
    await f.close();
  }
}, 30_000);

test("a junction at an old recorded location cannot make a fresh location look established", async () => {
  const f = await fixture();
  const a = join(f.root, "a"),
    b = join(f.root, "b"),
    fresh = join(f.root, "fresh");
  mkdirSync(a);
  mkdirSync(fresh);
  f.owner.put(
    registry,
    `project/${oldId}`,
    { name: "old", root: realpathSync.native(a) },
    actor,
    { expectRevision: 0 },
  );
  renameSync(a, b);
  symlinkSync(fresh, a, process.platform === "win32" ? "junction" : "dir");
  try {
    await requireRegisteredStore(f.device, fresh);
    await requireRegisteredStore(f.device, a);
  } finally {
    await f.close();
  }
}, 30_000);

test("registration of a moved database does not resolve its previously recorded path", async () => {
  const f = await fixture();
  const denied = join(f.root, "denied");
  const project = (await f.project.open(true))!;
  project.put("forge/core-project", "identity", { id: oldId }, actor, {
    expectRevision: 0,
  });
  f.owner.put(
    registry,
    `project/${oldId}`,
    { name: "old", root: denied },
    actor,
    { expectRevision: 0 },
  );
  const spy = denySavedPath(denied);
  const opened = f.open(f.root);
  try {
    expect((await opened.levels.project())?.identity.id).toBe(oldId);
    expect(f.owner.get(registry, `project/${oldId}`)?.value).toMatchObject({
      root: f.root,
    });
  } finally {
    spy.mockRestore();
    await opened.close();
    await f.close();
  }
}, 30_000);

test("existing-only project lookup does not mint or block a later write in the same call", async () => {
  const f = await fixture(true);
  const opened = f.open(f.root);
  const asyncLevels = createAsyncLevels(opened.levels);
  try {
    expect(await opened.levels.project({ existing: true })).toBeUndefined();
    expect(await asyncLevels.project({ existing: true })).toBeUndefined();
    expect(existsSync(f.path)).toBe(false);
    expect(f.owner.list(registry)).toEqual([]);
    const minted = await asyncLevels.project();
    expect(minted).toBeDefined();
    expect(existsSync(f.path)).toBe(true);
    expect(f.owner.list(registry)).toHaveLength(1);
    expect((await opened.levels.project({ existing: true }))?.identity).toEqual(
      minted?.identity,
    );
    expect((await asyncLevels.project({ existing: true }))?.identity).toEqual(
      minted?.identity,
    );
  } finally {
    await opened.close();
    await f.close();
  }
}, 30_000);
