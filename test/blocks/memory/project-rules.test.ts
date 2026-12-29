import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writePrivateTextIfAbsent } from "../../../src/adapters/fs/durable-io.ts";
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

for (const known of [false, true]) {
  test(`project rule before and after registration with d2e2406bf registry entry present=${known}`, async () => {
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
    done(
      await h.call("memory.add", { level: "project", text: "ordinary note" }),
    );
    expect(
      Object.keys(
        JSON.parse(readFileSync(file, "utf8")) as Record<string, string>,
      ),
    ).toEqual(known ? ["note/000000009"] : []);
    await check();
  }, 30000);
}
