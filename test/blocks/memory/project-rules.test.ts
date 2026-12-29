import { createHash } from "node:crypto";
import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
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

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const stampOf = (text: string) =>
  JSON.stringify([text, ["rule"], "general", undefined]);

function openUpgrade(dir: string, id: string) {
  const upgrade = memoryUpgrade(dir, { known: true });
  upgrade.capture(true, undefined, false, id);
  return upgrade;
}

function runUpgradeChild(dir: string, id: string, ready: string, code: string) {
  const mod = join(import.meta.dir, "../../../src/assembly/index.ts");
  return Bun.spawn(
    [
      process.execPath,
      "-e",
      `import { writeFileSync } from "node:fs"; import { memoryUpgrade } from ${JSON.stringify(mod)}; const u = memoryUpgrade(${JSON.stringify(dir)}, { known: true }); u.capture(true, undefined, false, ${JSON.stringify(id)}); writeFileSync(${JSON.stringify(ready)}, ""); ${code}`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
}

async function waitForFile(path: string) {
  const stop = Date.now() + 10_000;
  while (!existsSync(path) && Date.now() < stop) await Bun.sleep(10);
  expect(existsSync(path)).toBe(true);
}

test("two processes confirming different rules wait on the lock and both load", async () => {
  const dir = mkdtempSync(join(tmpdir(), "forge-rules-lock-"));
  const id = "0123456789abcdef";
  const file = join(dir, "memory-rules-" + id);
  const ready = join(dir, "ready");
  const stamp1 = stampOf("rule-one");
  const stamp2 = stampOf("rule-two");
  try {
    writeFileSync(file, "{}");
    const lock = lockDirectory(file + ".lock");
    const child = runUpgradeChild(
      dir,
      id,
      ready,
      `u.remember("note/000000001", ${JSON.stringify(stamp1)});`,
    );
    await waitForFile(ready);
    await Bun.sleep(100);
    expect(
      JSON.parse(readFileSync(file, "utf8")) as Record<string, string>,
    ).toEqual({});
    writeFileSync(
      file,
      JSON.stringify({ "note/000000002": sha("owner-confirmed:" + stamp2) }),
    );
    lock.release();
    expect(await child.exited).toBe(0);
    const reader = openUpgrade(dir, id);
    expect(reader.legacy(true, "note/000000001", stamp1)).toBe(true);
    expect(reader.legacy(true, "note/000000002", stamp2)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);

test("a confirmation written while convert seals survives and left-out baseline rules stay refused", async () => {
  const dir = mkdtempSync(join(tmpdir(), "forge-rules-seal-"));
  const id = "0123456789abcdef";
  const file = join(dir, "memory-rules-" + id);
  const ready = join(dir, "ready");
  const kept = stampOf("kept");
  const concurrent = stampOf("concurrent");
  const baseline = stampOf("left-out-baseline");
  try {
    writeFileSync(file, JSON.stringify({ "note/000000003": sha(baseline) }));
    const lock = lockDirectory(file + ".lock");
    const child = runUpgradeChild(
      dir,
      id,
      ready,
      `u.seal(true, { "note/000000001": ${JSON.stringify(kept)} });`,
    );
    await waitForFile(ready);
    await Bun.sleep(100);
    expect(existsSync(file + ".strict")).toBe(false);
    writeFileSync(
      file,
      JSON.stringify({
        "note/000000003": sha(baseline),
        "note/000000002": sha("owner-confirmed:" + concurrent),
      }),
    );
    lock.release();
    expect(await child.exited).toBe(0);
    const saved = JSON.parse(readFileSync(file, "utf8")) as Record<
      string,
      string
    >;
    for (const hash of Object.values(saved))
      expect(hash).toMatch(/^[a-f0-9]{64}$/);
    const reader = openUpgrade(dir, id);
    expect(reader.legacy(true, "note/000000001", kept)).toBe(true);
    expect(reader.legacy(true, "note/000000002", concurrent)).toBe(true);
    expect(reader.legacy(true, "note/000000003", baseline)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);

test("a lock held past the wait reports that the rule waits for confirmation and does not seal", () => {
  const dir = mkdtempSync(join(tmpdir(), "forge-rules-held-"));
  const id = "0123456789abcdef";
  const file = join(dir, "memory-rules-" + id);
  const stamp = stampOf("blocked");
  try {
    writeFileSync(file, "{}");
    const lock = lockDirectory(file + ".lock");
    try {
      const upgrade = openUpgrade(dir, id);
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
