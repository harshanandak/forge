import { createHash } from "node:crypto";
import { afterEach, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { projectTemp } from "../../support/project-temp.ts";
import { join } from "node:path";
import { lockDirectory } from "../../../src/adapters/fs/clone-files.ts";
import { writePrivateTextIfAbsent } from "../../../src/adapters/fs/durable-io.ts";
import { boardStore } from "../../../src/assembly/board/store.ts";
import { memoryUpgrade } from "../../../src/assembly/index.ts";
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

for (const path of [
  "memory",
  "known",
  "known stamped",
  "stamped",
  "other root",
  "other root with digest",
  "board",
  "interrupted",
  "recovery",
]) {
  const known = path.startsWith("known");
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
          ...(path.endsWith("stamped") && {
            ruleStamp: JSON.stringify([
              "project-only-rule",
              ["rule"],
              "general",
              null,
            ]),
          }),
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
    if (known || path.startsWith("other root")) {
      const device = LocalState.deviceRecords(h.deviceRoot);
      try {
        const owner = (await device.open(true))!;
        owner.put(
          "forge/core-projects",
          "project/" + id,
          { name: "project", root: known ? h.root : h.work },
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
    const file = join(h.deviceRoot, "memory-rules-" + id);
    if (path === "other root with digest") {
      const stamp = JSON.stringify([
        "project-only-rule",
        ["rule"],
        "general",
        null,
      ]);
      writeFileSync(
        file,
        JSON.stringify({
          "note/000000009": createHash("sha256").update(stamp).digest("hex"),
        }),
      );
    }
    await check();
    expect(existsSync(file)).toBe(path === "other root with digest");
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

test("a lock held past the wait reports that the rule waits for confirmation and does not seal", () => {
  const dir = mkdtempSync(join(projectTemp(), "forge-rules-held-"));
  const id = "0123456789abcdef";
  const file = join(dir, "memory-rules-" + id);
  const stamp = JSON.stringify(["blocked", ["rule"], "general", undefined]);
  try {
    writeFileSync(file, "{}");
    const lock = lockDirectory(file + ".lock");
    try {
      const upgrade = memoryUpgrade(dir, { known: true });
      upgrade.capture(true, undefined, false, id);
      expect(() => upgrade.remember("note/000000001", stamp)).toThrow(
        /saved.*waits for confirmation/i,
      );
      expect(() => upgrade.seal(true, { "note/000000001": stamp })).toThrow(
        /lock/i,
      );
      expect(existsSync(file + ".strict")).toBe(false);
    } finally {
      lock.release();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);

test("memorySnapshot returns manual restore instructions for a backslash path on POSIX", async () => {
  const dir = mkdtempSync(join(projectTemp(), "forge-snap-"));
  const desc = Object.getOwnPropertyDescriptor(process, "platform")!;
  try {
    Object.defineProperty(process, "platform", {
      value: "linux",
      configurable: true,
    });
    const state = new LocalState(join(dir, "a\\b", "state.sqlite"));
    try {
      await state.open(true);
      const snap = state.memorySnapshot(() => {});
      expect(snap.restore).toBe(
        "Stop Forge. Use Node's SQLite backup API to restore snapshot.path to snapshot.store. Check integrity before and after restoring.",
      );
    } finally {
      await state.close();
    }
  } finally {
    Object.defineProperty(process, "platform", desc);
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);

test("a damaged project rule list refuses remember with the repair command and seal repairs it", () => {
  const dir = mkdtempSync(join(projectTemp(), "forge-rules-damaged-"));
  const id = "0123456789abcdef";
  const file = join(dir, "memory-rules-" + id);
  const stamp = JSON.stringify(["rule", ["rule"], "general", undefined]);
  try {
    writeFileSync(file, "{");
    const upgrade = memoryUpgrade(dir, { known: true });
    upgrade.capture(true, undefined, false, id);
    expect(() => upgrade.remember("note/000000001", stamp)).toThrow(
      /damaged.*memory convert --confirm-rules --level project/i,
    );
    expect(readFileSync(file, "utf8")).toBe("{");
    expect(existsSync(file + ".strict")).toBe(false);
    upgrade.seal(true, { "note/000000001": stamp });
    expect(existsSync(file + ".strict")).toBe(true);
    const reader = memoryUpgrade(dir, { known: true });
    reader.capture(true, undefined, false, id);
    expect(reader.legacy(true, "note/000000001", stamp)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);

test("an unreadable project rule list folder refuses both remember and seal", () => {
  const dir = mkdtempSync(join(projectTemp(), "forge-rules-dir-"));
  const id = "0123456789abcdef";
  const file = join(dir, "memory-rules-" + id);
  const stamp = JSON.stringify(["rule", ["rule"], "general", undefined]);
  try {
    mkdirSync(file);
    const upgrade = memoryUpgrade(dir, { known: true });
    upgrade.capture(true, undefined, false, id);
    expect(() => upgrade.remember("note/000000001", stamp)).toThrow();
    expect(() => upgrade.seal(true, { "note/000000001": stamp })).toThrow();
    expect(existsSync(file + ".strict")).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);

test("an unpublished lock warns once while the rule list write waits", () => {
  const dir = mkdtempSync(join(projectTemp(), "forge-rules-warn-"));
  const id = "0123456789abcdef";
  const file = join(dir, "memory-rules-" + id);
  const stamp = JSON.stringify(["blocked", ["rule"], "general", undefined]);
  try {
    writeFileSync(file, "{}");
    mkdirSync(file + ".lock");
    writeFileSync(
      join(
        file + ".lock",
        ".forge-owner-11111111-1111-1111-1111-111111111111.tmp",
      ),
      "{}",
    );
    const upgrade = memoryUpgrade(dir, { known: true });
    upgrade.capture(true, undefined, false, id);
    let warnings = 0;
    const spy = spyOn(process, "emitWarning").mockImplementation(() => {
      warnings++;
    });
    try {
      expect(() => upgrade.remember("note/000000001", stamp)).toThrow(
        /saved.*waits for confirmation/i,
      );
    } finally {
      spy.mockRestore();
    }
    expect(warnings).toBe(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);

test("an unreadable project rule list says the note was saved and how to repair it", () => {
  const dir = mkdtempSync(join(projectTemp(), "forge-rules-unreadable-"));
  const id = "0123456789abcdef";
  const file = join(dir, "memory-rules-" + id);
  const stamp = JSON.stringify(["blocked", ["rule"], "general", undefined]);
  try {
    mkdirSync(file);
    const upgrade = memoryUpgrade(dir, { known: true });
    upgrade.capture(true, undefined, false, id);
    const message = (() => {
      try {
        upgrade.remember("note/000000001", stamp);
        return "";
      } catch (error) {
        return String(error);
      }
    })();
    expect(message).toMatch(
      /note was saved.*does not load yet.*memory convert --confirm-rules --level project/i,
    );
    expect(() => upgrade.seal(true, {})).toThrow(
      /^INPUT_INVALID: Rule confirmation failed.*unreadable/i,
    );
    expect(message).toContain(`memory-rules-${id}`);
    expect(message).not.toContain(dir);
    expect(existsSync(file + ".strict")).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);
