import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { createSqliteStore } from "../../src/adapters/store-sqlite/index.ts";
import { done } from "../blocks/memory/lib.ts";
import { STORE, using } from "./existing-store.fixture.ts";

async function snapshot(path: string) {
  const opened = await createSqliteStore(path).open({
    path,
    readOnly: true,
    existingOnly: true,
  });
  if (!opened.ok) throw new Error(opened.unavailable.reason);
  try {
    if (!opened.handle.value.readSnapshot)
      throw new Error("snapshot reads unavailable");
    return opened.handle.value.readSnapshot(() => undefined);
  } finally {
    await opened.handle.close();
  }
}

test("issue show list and ready leave the store generation unchanged", async () => {
  await using({}, async (r) => {
    const { id } = done(
      await r.call("issue.create", { title: "generation", kind: "task" }),
    ) as { id: string };
    const before = await snapshot(STORE(r.s));
    done(await r.call("issue.show", { id }));
    done(await r.call("issue.list", {}));
    done(await r.call("issue.ready", {}));
    expect(await snapshot(STORE(r.s))).toEqual(before);
  });
}, 30_000);

test("successful failed and cancelled invocations leave the store file deletable", async () => {
  await using({}, async (r) => {
    const { id } = done(
      await r.call("issue.create", { title: "generation", kind: "task" }),
    ) as { id: string };
    done(await r.call("issue.show", { id }));
    expect((await r.call("issue.show", { id: "forge-404040" })).ok).toBe(false);
    const controller = new AbortController();
    controller.abort();
    expect(
      (
        await r.assembly.catalog.invoke(
          r.request("issue.show", { id }),
          controller.signal,
        )
      ).ok,
    ).toBe(false);
    rmSync(STORE(r.s));
  });
}, 30_000);
