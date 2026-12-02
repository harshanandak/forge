import { expect, test } from "bun:test";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createSqliteStore } from "../../src/adapters/store-sqlite/index.ts";
import { done } from "../blocks/memory/lib.ts";
import { LocalState, STORE, using } from "./existing-store.fixture.ts";

for (const fault of [
  "caller-missing",
  "missing",
  "empty",
  "empty-grow",
  "truncate",
] as const)
  test(`existing-store open refuses ${fault} without creating or changing it`, async () => {
    await using({}, async (r) => {
      done(await r.call("issue.create", { title: "seed", kind: "task" }));
      await r.assembly.close();
      const path = STORE(r.s),
        saved = readFileSync(path);
      if (fault.startsWith("empty")) writeFileSync(path, "");
      const store = createSqliteStore(r.s.root, {
        step(name) {
          if (name !== "identity-checked") return;
          if (fault === "missing") renameSync(path, path + ".retained");
          if (fault === "truncate") writeFileSync(path, "");
          if (fault === "empty-grow") writeFileSync(path, saved);
        },
      });
      if (fault === "caller-missing") {
        const state = new LocalState(
          path,
          {
            open(options) {
              renameSync(path, path + ".retained");
              return store.open(options);
            },
          },
          undefined,
          async () => {
            throw new Error("restore store");
          },
        );
        await expect(state.open(true)).rejects.toThrow("restore store");
        expect(existsSync(path)).toBe(false);
        await state.close();
        return;
      }
      const result = await store.open({ path, readOnly: false });
      if (result.ok) await result.handle.close();
      expect(existsSync(path)).toBe(fault !== "missing");
      if (fault !== "missing")
        expect(readFileSync(path)).toEqual(
          fault === "empty-grow" ? saved : Buffer.alloc(0),
        );
      expect(result.ok).toBe(false);
    });
  }, 30_000);

test("an explicit first initialization publishes a usable store", async () => {
  await using({}, async (r) => {
    const state = new LocalState(STORE(r.s));
    await state.create(async (staged) => {
      expect(await staged.open(true)).toBeDefined();
    });
    expect(existsSync(STORE(r.s))).toBe(true);
    const { id } = done(
      await r.call("issue.create", { title: "first", kind: "task" }),
    ) as { id: string };
    done(await r.call("issue.show", { id }));
  });
}, 30_000);
