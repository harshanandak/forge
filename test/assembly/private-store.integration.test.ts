import { expect, setDefaultTimeout, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalState } from "../../src/assembly/state.ts";
import { openAuthorityLock } from "../../src/adapters/store-sqlite/authority-lock.ts";

setDefaultTimeout(30_000);

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "forge-first-"));
  const folder = join(root, ".forge");
  const path = join(folder, "state.sqlite");
  const warnings: string[] = [];
  function state(before?: () => Promise<void>, failSync = false) {
    return new LocalState(
      path,
      undefined,
      failSync
        ? {
            platform: "linux",
            statSync,
            mkdirSync,
            closeSync: () => {},
            openSync: () => 0,
            fsyncSync() {
              if (existsSync(path) && statSync(path).nlink === 2)
                throw new Error("sync failed");
            },
          }
        : undefined,
      undefined,
      root,
      undefined,
      undefined,
      async () => {
        await before?.();
        return openAuthorityLock(root);
      },
      (w) => warnings.push(w.code),
    );
  }
  return {
    root,
    folder,
    path,
    state,
    warnings,
    [Symbol.dispose]() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

async function write(state: LocalState, key: string) {
  try {
    const owner = await state.open(true);
    owner!.put(
      "forge/test",
      key,
      true,
      { kind: "human", id: "test" },
      { expectRevision: 0 },
    );
  } finally {
    await state.close();
  }
}

test("a paused first writer opens the winner and both records survive", async () => {
  using f = fixture();
  let paused = false;
  await write(
    f.state(async () => {
      if (paused) return;
      paused = true;
      await write(f.state(undefined, true), "winner");
      expect(f.warnings).toEqual(["STORE_DURABILITY"]);
      expect(
        readdirSync(f.folder).some((name) =>
          name.startsWith("state.sqlite.reinit-"),
        ),
      ).toBe(true);
    }),
    "paused",
  );
  expect(statSync(f.path).nlink).toBe(1);
  const reader = f.state();
  try {
    expect(
      (await reader.open(false))!
        .list("forge/test")
        .map((row) => row.key)
        .sort(),
    ).toEqual(["paused", "winner"]);
  } finally {
    await reader.close();
  }
});

for (const recovery of [false, true])
  test(`folder sync failure warns after ${recovery ? "recovery" : "first write"} and leaves a usable store`, async () => {
    using f = fixture();
    const state = f.state(undefined, true);
    if (recovery) {
      try {
        await state.create((staged) => write(staged, "first"));
      } finally {
        await state.close();
      }
    } else await write(state, "first");
    expect(f.warnings).toEqual(["STORE_DURABILITY"]);
    expect(statSync(f.path).nlink).toBe(1);
    await write(f.state(), "second");
    const reader = f.state();
    try {
      expect((await reader.open(false))!.list("forge/test")).toHaveLength(2);
    } finally {
      await reader.close();
    }
  });

test("a killed creator leaves only private staging and the next writer succeeds", async () => {
  using f = fixture();
  const child = spawnSync(
    "node",
    [
      "--input-type=module",
      "-e",
      `
 import {LocalState} from "${new URL("../../src/assembly/state.ts", import.meta.url).href}";
 import {createSqliteStore} from "${new URL("../../src/adapters/store-sqlite/index.ts", import.meta.url).href}";
 const root=process.cwd();
 const store=createSqliteStore(root);
 const state=new LocalState(".forge/state.sqlite",{async open(options){
 const result=await store.open(options);
 if(result.ok)process.kill(process.pid,"SIGKILL");
 return result;
 }},undefined,undefined,root);
 await state.open(true);`,
    ],
    { cwd: f.root, encoding: "utf8" },
  );
  expect(child.status, child.stderr).not.toBe(0);
  expect(existsSync(f.path)).toBe(false);
  const leftover = readdirSync(f.folder).find((name) =>
    name.startsWith("state.sqlite.reinit-"),
  );
  expect(leftover).toBeDefined();
  await write(f.state(), "next");
  expect(readdirSync(f.folder)).toContain(leftover!);
});

test("missing reads leave no folder and an empty public store is refused", async () => {
  using f = fixture();
  const state = f.state();
  try {
    expect(await state.open(false)).toBeUndefined();
    expect(existsSync(f.folder)).toBe(false);
    mkdirSync(f.folder);
    writeFileSync(f.path, "");
    await rejects(state.open(true), /empty/);
    expect(statSync(f.path).size).toBe(0);
  } finally {
    await state.close();
  }
});
