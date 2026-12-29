import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writePrivateTextIfAbsent } from "../../../src/adapters/fs/durable-io.ts";
import { boardStore } from "../../../src/assembly/board/store.ts";
import { openLevels } from "../../../src/assembly/levels.ts";
import { LocalState } from "../../../src/assembly/state.ts";
import { done, openHarness, type Harness } from "./lib.ts";
let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

test("a competing first publisher keeps its memory record", async () => {
  h = await openHarness(["memory"]);
  const file = join(h.work, "memory-rules-device");
  expect(existsSync(file)).toBe(false);
  writeFileSync(file, "winner");
  writePrivateTextIfAbsent(file, "{}");
  expect(readFileSync(file, "utf8")).toBe("winner");
}, 30000);

for (const path of ["memory", "known", "board", "interrupted", "recovery"]) {
  const known = path === "known";
  test(`project rule before and after registration through ${path}`, async () => {
    h = await openHarness(["memory"]);
    const id = "0123456789abcdef";
    const actor = { kind: "agent" as const, id: "fixture" };
    const store = new LocalState(join(h.root, ".forge", "state.sqlite"));
    try {
      const owner = (await store.open(true))!;
      owner.put("forge/core-project", "identity", { id }, actor, {
        expectRevision: 0,
      });
      owner.put(
        "forge/memory",
        "note/000000009",
        {
          text: "project-only-rule",
          tags: ["rule"],
          scope: "general",
          links: [],
          previous: [],
        },
        actor,
        { expectRevision: 0 },
      );
    } finally {
      await store.close();
    }
    if (known) {
      const device = LocalState.deviceRecords(h.deviceRoot);
      try {
        const owner = (await device.open(true))!;
        owner.put(
          "forge/core-projects",
          "project/" + id,
          { name: "project", root: h.root },
          actor,
          { expectRevision: 0 },
        );
      } finally {
        await device.close();
      }
    }
    const check = async () => {
      const packet = JSON.stringify(
        done(await h!.call("memory.rules", { notes: true })),
      );
      expect(packet.includes("project-only-rule")).toBe(known);
      if (!known) expect(packet).toContain("1 rules await owner confirmation");
    };
    await check();
    const file = join(h.deviceRoot, "memory-rules-" + id);
    expect(existsSync(file)).toBe(false);
    const deviceState = LocalState.deviceRecords(h.deviceRoot);
    const options = {
      root: h.root,
      stateRoot: h.root,
      projectState: new LocalState(join(h.root, ".forge", "state.sqlite")),
      deviceState,
      requestId: "fixture",
    };
    try {
      if (path === "recovery") {
        const opened = openLevels({
          ...options,
          actor,
          namespace: "forge/core-project",
          servesProject: true,
          caller: "agent",
          write: true,
          replaceRegistration: true,
        });
        try {
          await opened.levels.project();
        } finally {
          await opened.close();
        }
      } else if (path === "board" || path === "interrupted") {
        const board = boardStore(options);
        const write = board(
          true,
          actor,
          new AbortController().signal,
          (state) => {
            state!.put("fixture", { saved: true }, { expectRevision: 0 });
            if (path === "interrupted") throw new Error("before publish");
          },
        );
        if (path === "interrupted")
          await expect(write).rejects.toThrow("before publish");
        else await write;
      } else {
        done(
          await h.call("memory.add", {
            level: "project",
            text: "ordinary note",
          }),
        );
      }
      const device = await deviceState.open(false);
      expect(!!device?.get("forge/core-projects", "project/" + id)).toBe(
        path !== "interrupted",
      );
    } finally {
      await options.projectState.close();
      await deviceState.close();
    }
    expect(
      Object.keys(
        JSON.parse(readFileSync(file, "utf8")) as Record<string, string>,
      ),
    ).toEqual(known ? ["note/000000009"] : []);
    await check();
  }, 30000);
}
