import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSqliteStore } from "../../../src/adapters/store-sqlite/index.ts";
import { boardStore } from "../../../src/assembly/board/store.ts";
import { LocalState } from "../../../src/assembly/state.ts";
import type { StorePort } from "../../../src/ports/store.ts";

test("Board requests reuse one store connection until a request fails, then reopen", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-board-reuse-"));
  try {
    const base = createSqliteStore(tmpdir());
    const opens = { device: 0, project: 0 };
    const counting = (kind: "device" | "project"): StorePort => ({
      open: (options) => {
        opens[kind]++;
        return base.open(options);
      },
    });
    const deviceState = new LocalState(":memory:", counting("device"));
    const projectState = new LocalState(":memory:", counting("project"));
    try {
      let checking = 0;
      let registrations = 0;
      const store = boardStore({
        root,
        stateRoot: root,
        deviceState,
        projectState,
        checking: () => {
          checking++;
        },
        beforeRegistration: () => {
          registrations++;
        },
        requestId: "board-reuse",
      });
      const actor = { kind: "agent", id: "reuse" } as const;
      const run = (write: boolean) =>
        store(write, actor, new AbortController().signal, (state) =>
          state?.get("missing"),
        );
      await run(true);
      await run(true);
      expect(opens.project).toBe(1);
      expect(opens.device).toBe(1);
      expect(checking).toBe(2);
      expect(registrations).toBeGreaterThanOrEqual(2);
      const aborted = new AbortController();
      aborted.abort();
      await expect(
        store(true, actor, aborted.signal, () => "unreached"),
      ).rejects.toThrow();
      expect(checking).toBe(2);
      await expect(
        store(true, actor, new AbortController().signal, () => {
          throw new Error("Store identity changed; reopen required");
        }),
      ).rejects.toThrow("reopen required");
      await run(true);
      expect(opens.project).toBe(2);
      expect(opens.device).toBe(2);
    } finally {
      await deviceState.close();
      await projectState.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("Board read requests acquire only the reader stores, and writes only the writer stores", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-board-readers-"));
  try {
    const base = createSqliteStore(tmpdir());
    const writerDevice = new LocalState(":memory:", base);
    const writerProject = new LocalState(":memory:", base);
    const readerDevice = new LocalState(":memory:", base);
    const readerProject = new LocalState(":memory:", base);
    const acquires = new Map<LocalState, boolean[]>();
    for (const state of [
      writerDevice,
      writerProject,
      readerDevice,
      readerProject,
    ]) {
      const acquire = state.acquire.bind(state);
      acquires.set(state, []);
      state.acquire = (...args: Parameters<LocalState["acquire"]>) => {
        acquires.get(state)!.push(args[0]);
        return acquire(...args);
      };
    }
    const calls = (state: LocalState) => [...acquires.get(state)!];
    try {
      const store = boardStore(
        {
          root,
          stateRoot: root,
          deviceState: writerDevice,
          projectState: writerProject,
          requestId: "board-readers",
        },
        { deviceState: readerDevice, projectState: readerProject },
      );
      const actor = { kind: "agent", id: "readers" } as const;
      const run = (write: boolean) =>
        store(write, actor, new AbortController().signal, (state) =>
          state?.get("missing"),
        );
      await run(true);
      const writerProjectAfterWrite = calls(writerProject);
      const writerDeviceAfterWrite = calls(writerDevice);
      expect(writerProjectAfterWrite).toContain(true);
      expect(calls(readerProject)).toEqual([]);
      await run(false);
      await run(false);
      expect(calls(writerProject)).toEqual(writerProjectAfterWrite);
      expect(calls(writerDevice)).toEqual(writerDeviceAfterWrite);
      const readerProjectAfterReads = calls(readerProject);
      expect(readerProjectAfterReads.length).toBeGreaterThanOrEqual(2);
      expect(readerProjectAfterReads).not.toContain(true);
      expect(calls(readerDevice)).not.toContain(true);
      await run(true);
      expect(calls(writerProject).length).toBeGreaterThan(
        writerProjectAfterWrite.length,
      );
      expect(calls(readerProject)).toEqual(readerProjectAfterReads);
    } finally {
      for (const state of [
        readerProject,
        readerDevice,
        writerProject,
        writerDevice,
      ])
        await state.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

for (const existing of [false, true]) {
  test(`Board authority refusal preserves registry (existing=${existing})`, async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-board-registration-"));
    const base = createSqliteStore(tmpdir());
    const deviceState = new LocalState(":memory:", base);
    let bound = false;
    const check = () => {
      if (bound) throw new Error("cloud binding published");
    };
    const projectState = new LocalState(
      ":memory:",
      base,
      undefined,
      undefined,
      undefined,
      check,
      undefined,
      () =>
        Promise.resolve({
          enter(verify) {
            verify();
            return () => {};
          },
          close() {},
        }),
    );
    const device = await deviceState.acquire(true);
    const project = await projectState.acquire(true);
    try {
      const actor = { kind: "agent", id: "board" } as const;
      const id = "0123456789abcdef";
      const namespace = "forge/core-projects";
      const key = "project/" + id;
      project.value!.put("forge/core-project", "identity", { id }, actor, {
        expectRevision: 0,
      });
      if (existing)
        device.value!.put(namespace, key, { name: "old", root }, actor, {
          expectRevision: 0,
        });
      const before = device.value!.get(namespace, key);
      let checks = 0;
      const store = boardStore({
        root,
        stateRoot: root,
        deviceState,
        projectState,
        requestId: "registration",
        beforeRegistration() {
          check();
          if (++checks === 2) bound = true;
        },
      });
      const write = () =>
        store(true, actor, new AbortController().signal, (state) =>
          state!.put("message", {}, { expectRevision: 0 }),
        );
      await expect(write()).rejects.toThrow("cloud binding published");
      expect(device.value!.get(namespace, key)).toEqual(before);
      bound = false;
      await write();
      expect(device.value!.get(namespace, key)?.revision).toBe(
        existing ? 2 : 1,
      );
    } finally {
      await device.close();
      await project.close();
      await deviceState.close();
      await projectState.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
}

test.each(["another registration", "a new cloud binding"])(
  "a saved Board write keeps its result when %s stops device registration",
  async (cause) => {
    const root = mkdtempSync(join(tmpdir(), "forge-board-registration-"));
    const base = createSqliteStore(tmpdir());
    const deviceState = new LocalState(":memory:", base);
    const projectState = new LocalState(":memory:", base);
    const device = await deviceState.acquire(true);
    const project = await projectState.acquire(true);
    try {
      const actor = { kind: "agent", id: "board" } as const;
      const id = "0123456789abcdef";
      project.value!.put("forge/core-project", "identity", { id }, actor, {
        expectRevision: 0,
      });
      const notes: string[] = [];
      let bound = false;
      const store = boardStore(
        {
          root,
          stateRoot: root,
          deviceState,
          projectState,
          requestId: "registration",
          beforeRegistration() {
            if (bound) throw new Error("cloud binding published");
          },
        },
        undefined,
        (warning) => notes.push(warning.message),
      );
      const saved = await store(
        true,
        actor,
        new AbortController().signal,
        (state) => {
          const message = state!.put("message", {}, { expectRevision: 0 });
          if (cause === "a new cloud binding") bound = true;
          else
            device.value!.put(
              "forge/core-projects",
              `project/${id}`,
              { name: "other", root: join(root, "elsewhere") },
              actor,
              { expectRevision: 0 },
            );
          return message;
        },
      );
      expect(saved.revision).toBe(1);
      if (bound)
        expect(
          device.value!.get("forge/core-projects", `project/${id}`),
        ).toBeUndefined();
      expect(notes).toEqual([
        "The Board operation was saved, but this project could not be registered on this device. The next Board write tries again.",
      ]);
    } finally {
      await device.close();
      await project.close();
      await deviceState.close();
      await projectState.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
  30_000,
);
