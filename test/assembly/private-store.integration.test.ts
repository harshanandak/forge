import { expect, setDefaultTimeout, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProcessPort } from "../../src/adapters/process/index.ts";
import { excludeStore } from "../../src/assembly/store-exclude.ts";
import { LocalState } from "../../src/assembly/state.ts";
import { openAuthorityLock } from "../../src/adapters/store-sqlite/authority-lock.ts";

import {
  writePrivateFile,
  securedFileOps,
} from "../../src/adapters/store-sqlite/file-ops.ts";
import { privateFileGuard } from "../../src/adapters/store-sqlite/private-files.ts";
import { windowsPrivateFiles } from "../../src/adapters/process/windows-acl.ts";

setDefaultTimeout(30_000);
const script = fileURLToPath(
  new URL("../node-fixtures/state/private-store.mjs", import.meta.url),
);

function fixture(exclude?: () => Promise<void>, project = true) {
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
      project ? root : undefined,
      undefined,
      undefined,
      async () => {
        await before?.();
        return openAuthorityLock(root);
      },
      (w) => warnings.push(w.code),
      exclude,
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

for (const mode of ["first write", "explicit create", "without project root"]) {
  const create = async (state: LocalState) => {
    if (mode !== "explicit create") return write(state, "first");
    try {
      await state.create((staged) => write(staged, "first"));
    } finally {
      await state.close();
    }
  };

  test(`${mode} excludes the store once before publication`, async () => {
    let calls = 0;
    using f = fixture(() => {
      expect(existsSync(f.path)).toBe(false);
      calls++;
      return Promise.resolve();
    }, mode !== "without project root");
    await create(f.state());
    await write(f.state(), "second");
    expect(calls).toBe(1);
  });

  test(`${mode} leaves no store or staging directory if exclusion throws`, async () => {
    using f = fixture(() => {
      return Promise.reject(new Error("exclude refused"));
    }, mode !== "without project root");
    await rejects(create(f.state()), /exclude refused/);
    expect(existsSync(f.path)).toBe(false);
    expect(existsSync(f.folder) ? readdirSync(f.folder) : []).toEqual([]);
  });
}

test("two first writers that both find a missing Git rule preserve existing lines and both records", async () => {
  const port = createProcessPort();
  const ready = Promise.withResolvers<void>();
  let missing = 0;
  using f = fixture(async () => {
    const warning = await excludeStore(
      f.root,
      {
        ...port,
        async run(executable, args, options) {
          const git = spawnSync(executable.path, args, {
            cwd: options.cwd,
            env: options.env,
            encoding: "utf8",
          });
          const result = {
            exitCode: git.status,
            stdout: git.stdout,
            stderr: git.stderr,
            signal: git.signal,
            truncated: false,
            timedOut: false,
            durationMs: 0,
          };
          if (args[0] === "check-ignore" && result.exitCode === 1) {
            if (++missing === 2) ready.resolve();
            await ready.promise;
          }
          return result;
        },
      },
      { ...process.env, HOME: f.root, XDG_CONFIG_HOME: f.root },
    );
    expect(warning).toBeUndefined();
  });
  expect(spawnSync("git", ["init", "-q", f.root]).status).toBe(0);
  const exclude = join(f.root, ".git/info/exclude");
  mkdirSync(join(f.root, ".git/info"), { recursive: true });
  const original = "# local rules\n*.log\n";
  writeFileSync(exclude, original);
  await Promise.all([write(f.state(), "a"), write(f.state(), "b")]);
  expect(missing).toBe(2);
  expect(readFileSync(exclude, "utf8")).toBe(
    original + "/.forge/state.sqlite*\n",
  );
  const reader = f.state();
  try {
    expect(
      (await reader.open(false))!
        .list("forge/test")
        .map((row) => row.key)
        .sort(),
    ).toEqual(["a", "b"]);
  } finally {
    await reader.close();
  }
});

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
  const child = spawnSync("node", [script, "kill"], {
    cwd: f.root,
    encoding: "utf8",
  });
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
    writePrivateFile(
      f.path,
      new Uint8Array(),
      process.platform === "win32"
        ? securedFileOps(privateFileGuard(windowsPrivateFiles()))
        : undefined,
    );
    await rejects(state.open(true), /empty/);
    expect(statSync(f.path).size).toBe(0);
  } finally {
    await state.close();
  }
});

test("an existing store waits for the publisher to remove its staging link", async () => {
  using f = fixture();
  const publisher = spawn("node", [script, "pause"], {
    cwd: f.root,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const done = once(publisher, "exit");
  const release = () => writeFileSync(join(f.root, "release"), "");
  try {
    await Promise.race([once(publisher.stdout, "data"), done]);
    expect(statSync(f.path).nlink).toBe(2);
    const state = new LocalState(
      f.path,
      undefined,
      undefined,
      undefined,
      f.root,
      undefined,
      undefined,
      () =>
        openAuthorityLock(f.root, {
          step(step) {
            if (step === "begin") release();
          },
        }),
    );
    await write(state, "second");
  } finally {
    release();
    expect((await done)[0]).toBe(0);
  }
  const reader = f.state();
  try {
    expect(
      (await reader.open(false))!
        .list("forge/test")
        .map((row) => row.key)
        .sort(),
    ).toEqual(["pause", "second"]);
  } finally {
    await reader.close();
  }
});

test("a permanent second link is still refused under authority", async () => {
  using f = fixture();
  await write(f.state(), "first");
  linkSync(f.path, join(f.folder, "extra"));
  await rejects(write(f.state(), "second"), /Hard-linked/);
});

test("a restore fence appearing during staging prevents publication into a missing path", async () => {
  using f = fixture();
  const fence = f.path + ".restore-lock";
  await rejects(
    write(
      f.state(() => writeFile(fence, "")),
      "first",
    ),
    /fenced for restore/,
  );
  expect(existsSync(f.path)).toBe(false);
});
