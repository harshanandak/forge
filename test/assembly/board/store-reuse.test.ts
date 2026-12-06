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

test("Board read requests pin read-only connections, never the pinned writer", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-board-readers-"));
  try {
    const base = createSqliteStore(tmpdir());
    const modes: string[] = [];
    const counting = (kind: string): StorePort => ({
      open: (options) => {
        modes.push(`${kind}:${options.readOnly ? "read" : "write"}`);
        return base.open(options);
      },
    });
    const writerDevice = new LocalState(":memory:", counting("writer-device"));
    const writerProject = new LocalState(
      ":memory:",
      counting("writer-project"),
    );
    const readerDevice = new LocalState(":memory:", counting("reader-device"));
    const readerProject = new LocalState(
      ":memory:",
      counting("reader-project"),
    );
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
      const afterWrite = [...modes];
      expect(afterWrite).toContain("writer-project:write");
      await run(false);
      await run(false);
      expect(modes.slice(0, afterWrite.length)).toEqual(afterWrite);
      expect(
        modes
          .slice(afterWrite.length)
          .every(
            (mode) => mode.startsWith("reader-") && mode.endsWith(":read"),
          ),
      ).toBe(true);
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
