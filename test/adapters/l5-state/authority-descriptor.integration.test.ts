import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { openAuthorityLock } from "../../../src/adapters/store-sqlite/authority-lock.ts";
import { createSqliteStore } from "../../../src/adapters/store-sqlite/index.ts";

setDefaultTimeout(30_000);

const url = new URL(
  "../../../src/adapters/store-sqlite/authority-lock.ts",
  import.meta.url,
);
const open = (root: string, step?: (name: string) => void) =>
  openAuthorityLock(root, { busyTimeout: 0, ...(step && { step }) });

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
      using _exit = { [Symbol.dispose]: exit };
      expect(descriptors).toEqual(["pin"]);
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
        (
          await Promise.race([
            once(createInterface({ input: child.stdout }), "line"),
            done.then(() => undefined),
          ])
        )?.[0],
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

test.skipIf(process.platform !== "linux")(
  "EEXIST and busy preserve another SQLite holder in this process",
  async () => {
    await fixture(async (root, path) => {
      let holder: Database | undefined;
      const lock = await open(root, (step) => {
        if (step === "create") {
          holder = new Database(path);
          holder.exec("PRAGMA journal_mode=MEMORY; BEGIN IMMEDIATE");
        }
        if (step === "pin") {
          const pins = readdirSync("/proc/self/fd").filter((fd) => {
            try {
              return readlinkSync(join("/proc/self/fd", fd)) === path;
            } catch {
              return false;
            }
          });
          expect(pins).toHaveLength(2);
        }
      });
      const probe = () =>
        spawnSync(process.execPath, args(root), {
          encoding: "utf8",
          windowsHide: true,
          timeout: 5000,
        }).stdout.trim();
      try {
        expect(probe()).toBe("busy");
        expect(refusal(() => lock.enter(() => {}))).toMatchObject({
          error: { code: "UNAVAILABLE", retry: "safe" },
        });
        expect(probe()).toBe("busy");
      } finally {
        holder?.close();
        lock.close();
      }
    });
  },
);

test("authority wrappers share the holder's descriptor until the last section exits", async () => {
  await fixture(async (root) => {
    const outerTrace: string[] = [];
    const innerTrace: string[] = [];
    {
      const outer = await open(root, (step) => outerTrace.push(step));
      using _outer = { [Symbol.dispose]: () => outer.close() };
      const exit = outer.enter(() => {});
      using _exit = { [Symbol.dispose]: exit };
      const inner = await open(root, (step) => innerTrace.push(step));
      using _inner = { [Symbol.dispose]: () => inner.close() };
      const leave = inner.enter(() => {});
      using _leave = { [Symbol.dispose]: leave };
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

for (const recovered of [true, false])
  test.skipIf(process.platform === "win32")(
    `identity drift after BEGIN retries once (${recovered ? "recovered" : "persistent"})`,
    async () => {
      await fixture(async (root, path) => {
        let attempts = 0;
        let checks = 0;
        const lock = await open(root, (step) => {
          if (step !== "begin") return;
          if (++attempts === 1) {
            renameSync(path, path + ".old");
            writeFileSync(path, "");
          } else if (attempts === 2 && recovered) {
            renameSync(path + ".old", path);
          }
        });
        try {
          const enter = () =>
            lock.enter(() => {
              checks++;
            })();
          if (recovered) enter();
          else expect(enter).toThrow("write-authority lock is unsafe");
          expect([attempts, checks]).toEqual([2, Number(recovered)]);
        } finally {
          lock.close();
        }
      });
    },
  );

test.skipIf(process.platform === "win32")(
  "a connection that saw identity drift is replaced before the retry",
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
      const exec = Object.getOwnPropertyDescriptor(Database.prototype, "exec")!
        .value as Database["exec"];
      const begun = new Set<Database>();
      const sqlite = spyOn(Database.prototype, "exec").mockImplementation(
        function (this: Database, sql, ...params) {
          if (sql === "BEGIN IMMEDIATE") {
            if (begun.has(this)) {
              throw Object.assign(new Error("disk I/O error"), {
                code: "SQLITE_IOERR_VNODE",
              });
            }
            begun.add(this);
          }
          return exec.call(this, sql, ...params);
        },
      );
      try {
        lock.enter(() => {
          checks++;
        })();
        expect([attempts, checks]).toEqual([2, 1]);
      } finally {
        sqlite.mockRestore();
        lock.close();
      }
    });
  },
);

for (const statement of ["PRAGMA busy_timeout=0", "BEGIN IMMEDIATE"])
  test(`authority replaces a stale connection after VNODE from ${statement} on the original inode`, async () => {
    await fixture(async (root, path) => {
      const lock = await open(root);
      const identity = lstatSync(path);
      const exec = Object.getOwnPropertyDescriptor(Database.prototype, "exec")!
        .value as Database["exec"];
      const failed: Database[] = [];
      const sqlite = spyOn(Database.prototype, "exec").mockImplementation(
        function (this: Database, sql, ...params) {
          if (sql === statement && failed.length === 0) {
            if (process.platform !== "win32") {
              renameSync(path, path + ".old");
              writeFileSync(path, "");
              renameSync(path + ".old", path);
            }
            failed.push(this);
            throw Object.assign(new Error("disk I/O error"), {
              code: "SQLITE_IOERR_VNODE",
            });
          }
          return exec.call(this, sql, ...params);
        },
      );
      try {
        let admitted = 0;
        expect(() =>
          lock.enter(() => {
            admitted++;
          })(),
        ).not.toThrow();
        expect(failed).toHaveLength(1);
        expect(admitted).toBe(1);
        expect(() => failed[0]?.query("SELECT 1").get()).toThrow();
        expect(lstatSync(path)).toMatchObject({
          dev: identity.dev,
          ino: identity.ino,
          size: 0,
        });
      } finally {
        sqlite.mockRestore();
        lock.close();
      }
    });
  });
