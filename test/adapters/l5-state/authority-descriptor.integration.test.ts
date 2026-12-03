import { expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { createSqliteStore } from "../../../src/adapters/store-sqlite/index.ts";

setDefaultTimeout(30_000);

const url = new URL(
  "../../../src/adapters/store-sqlite/authority-lock.ts",
  import.meta.url,
);
type Exit = (() => void) & { verify?: () => void };
type Open = (
  root: string,
  hooks: { busyTimeout: number; step(name: string): void },
) => Promise<{
  enter(check: () => void): Exit;
  close(): void;
}>;
const open = async (root: string, step: (name: string) => void = () => {}) => {
  const api = (await import(url.href)) as { openAuthorityLock: Open };
  return api.openAuthorityLock(root, { busyTimeout: 0, step });
};

async function fixture(run: (root: string, path: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "forge-authority-fd-"));
  mkdirSync(join(root, ".forge"));
  try {
    await run(root, join(root, ".forge", "authority.lock"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const peer = `
  import { openAuthorityLock } from ${JSON.stringify(url.href)};
  const lock = await openAuthorityLock(process.argv[1], { busyTimeout: 0 });
  try {
    const exit = lock.enter(() => {});
    console.log("held");
    if (process.argv[2]) for await (const _ of process.stdin) break;
    exit();
  } catch (error) {
    if (error.error?.code !== "UNAVAILABLE" || error.error?.retry !== "safe") throw error;
    console.log("busy");
  } finally {
    lock.close();
  }
`;
const args = (root: string) => ["--input-type=module", "-e", peer, root];

function refusal(run: () => void): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("Expected authority refusal");
}

test("authority EEXIST keeps the winner's inode and owns one pinned descriptor", async () => {
  await fixture(async (root, path) => {
    let winner: { dev: number; ino: number } | undefined;
    const descriptors: string[] = [];
    const lock = await open(root, (step) => {
      if (step === "create") {
        writeFileSync(path, "", { flag: "wx", mode: 0o600 });
        winner = lstatSync(path);
      } else if (step === "pin" || step === "unpin") descriptors.push(step);
    });
    try {
      const current = lstatSync(path);
      expect(winner).toMatchObject({ dev: current.dev, ino: current.ino });
      const exit = lock.enter(() => {});
      expect(descriptors).toEqual(["pin"]);
      exit();
    } finally {
      lock.close();
    }
    expect(descriptors).toEqual(["pin", "unpin"]);
  });
});

test("authority contention leaves the provisional descriptor pinned until owner close", async () => {
  await fixture(async (root) => {
    const trace: string[] = [];
    const lock = await open(root, (step) => trace.push(step));
    const child = spawn(process.execPath, [...args(root), "wait"], {
      windowsHide: true,
    });
    const done = once(child, "exit");
    try {
      expect(
        (await once(createInterface({ input: child.stdout }), "line"))[0],
      ).toBe("held");
      expect(refusal(() => lock.enter(() => {}))).toMatchObject({
        error: { code: "UNAVAILABLE", retry: "safe" },
      });
      expect(trace).toEqual(["create", "pin", "begin"]);
      child.stdin.end("release\n");
      await done;
      lock.enter(() => {})();
    } finally {
      child.kill();
      await done;
      lock.close();
    }
    expect(trace).toEqual([
      "create",
      "pin",
      "begin",
      "begin",
      "rollback",
      "close",
      "unpin",
    ]);
  });
});

test("authority wrappers share the holder's descriptor until the last section exits", async () => {
  await fixture(async (root) => {
    const outerTrace: string[] = [];
    const innerTrace: string[] = [];
    const outer = await open(root, (step) => outerTrace.push(step));
    const exit = outer.enter(() => {});
    const inner = await open(root, (step) => innerTrace.push(step));
    const leave = inner.enter(() => {});
    try {
      outer.close();
      inner.close();
      exit();
      expect(outerTrace).toEqual(["create", "pin", "begin"]);
      expect(innerTrace).toEqual([]);
      const peerResult = spawnSync(process.execPath, args(root), {
        encoding: "utf8",
        windowsHide: true,
        timeout: 5000,
      });
      expect([peerResult.status, peerResult.stdout.trim()]).toEqual([
        0,
        "busy",
      ]);
    } finally {
      leave();
      exit();
      inner.close();
      outer.close();
    }
    expect(outerTrace).toEqual([
      "create",
      "pin",
      "begin",
      "rollback",
      "close",
      "unpin",
    ]);
    expect(innerTrace).toEqual([]);
  });
});

test.skipIf(process.platform === "win32")(
  "replacement before store commit rolls back the row",
  async () => {
    await fixture(async (root, path) => {
      const lock = await open(root);
      const opened = await createSqliteStore(root).open({
        path: ":memory:",
        readOnly: false,
        guard: () => lock.enter(() => {}),
      });
      if (!opened.ok) throw new Error(opened.unavailable.reason);
      const db = opened.handle.value;
      try {
        db.exec("CREATE TABLE test_rows (n INTEGER)");
        expect(
          refusal(() =>
            db.transaction(() => {
              db.run("INSERT INTO test_rows VALUES (1)");
              renameSync(path, path + ".old");
              writeFileSync(path, "");
            }),
          ),
        ).toMatchObject({ error: { code: "UNAVAILABLE", retry: "never" } });
        renameSync(path + ".old", path);
        expect(db.all("SELECT n FROM test_rows")).toEqual([]);
      } finally {
        await opened.handle.close();
        lock.close();
      }
    });
  },
);

test.skipIf(process.platform === "win32")(
  "identity drift after BEGIN releases and retries once before checking authority",
  async () => {
    await fixture(async (root, path) => {
      let attempts = 0;
      let checks = 0;
      const lock = await open(root, (step) => {
        if (step !== "begin") return;
        if (++attempts === 1) {
          renameSync(path, path + ".old");
          writeFileSync(path, "");
        } else if (attempts === 2) {
          renameSync(path + ".old", path);
        }
      });
      try {
        lock.enter(() => {
          checks++;
        })();
        expect([attempts, checks]).toEqual([2, 1]);
      } finally {
        lock.close();
      }
    });
  },
);
