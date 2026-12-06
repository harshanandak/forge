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
