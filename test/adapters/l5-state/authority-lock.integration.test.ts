import { expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { createSqliteStore } from "../../../src/adapters/store-sqlite/index.ts";
import { openAuthorityLock as openLock } from "../../../src/adapters/store-sqlite/authority-lock.ts";
import type { StateImageStore } from "../../../src/core/state/index.ts";
import type { StoreOpenOptions } from "../../../src/ports/store.ts";

setDefaultTimeout(30_000);

const source = new URL(
  "../../../src/adapters/store-sqlite/authority-lock.ts",
  import.meta.url,
).href;
const built = new URL(
  "../../../dist/src/adapters/store-sqlite/authority-lock.js",
  import.meta.url,
).href;
const busy = {
  error: expect.objectContaining({
    code: "UNAVAILABLE",
    retry: "safe",
  }) as unknown,
};
async function authorityFixture(
  run: (root: string, path: string) => Promise<void>,
) {
  const root = mkdtempSync(join(tmpdir(), "forge-authority-"));
  mkdirSync(join(root, ".forge"));
  try {
    await run(root, join(root, ".forge", "authority.lock"));
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}

const peerCode = (module: string) => `
  import { openAuthorityLock } from ${JSON.stringify(module)};
  const lock = await openAuthorityLock(process.argv[1], {busyTimeout: 0});
  try {
    const exit = lock.enter(() => {});
    process.stdout.write("held\\n");
    if (process.argv[2] === "wait") {
      process.stdin.resume();
      for await (const _ of process.stdin) break;
    }
    exit();
  } catch (error) {
    if (error.error?.code !== "UNAVAILABLE" || error.error?.retry !== "safe") throw error;
    process.stdout.write("busy\\n");
  } finally {
    lock.close();
  }
`;
const argv = (root: string, mode: string, module = source) => [
  "--input-type=module",
  "-e",
  peerCode(module),
  root,
  mode,
];
function probe(root: string, runtime = process.execPath, module = source) {
  const result = spawnSync(runtime, argv(root, "once", module), {
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  return result.stdout.trim();
}

for (const mode of ["graceful", "killed"]) {
  test(`live ${mode} peer excludes Bun and packed Node without changing lock bytes or identity`, async () => {
    await authorityFixture(async (root, path) => {
      const lock = await openLock(root, { busyTimeout: 0 });
      const identity = lstatSync(path);
      const child = spawn(process.execPath, argv(root, "wait"), {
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
        expect(() => lock.enter(() => {})).toThrow(
          expect.objectContaining(busy),
        );
        const node = Bun.which("node")!;
        expect(probe(root, node, built)).toBe("busy");
        const held = lstatSync(path);
        expect([held.dev, held.ino, held.size]).toEqual([
          identity.dev,
          identity.ino,
          0,
        ]);
        expect(readdirSync(join(root, ".forge"))).toEqual(["authority.lock"]);
        if (mode === "killed") child.kill("SIGKILL");
        else child.stdin.end("release\n");
        await done;
        const deadline = performance.now() + 5000;
        let result = probe(root, node, built);
        while (
          mode === "killed" &&
          process.platform === "win32" &&
          result === "busy" &&
          performance.now() < deadline
        )
          result = probe(root, node, built);
        expect(result).toBe("held");
        expect(lstatSync(path).size).toBe(0);
      } finally {
        child.kill();
        await done;
        lock.close();
      }
    });
  });
}

test("nested and duplicate exits keep the actual holder and check each caller", async () => {
  await authorityFixture(async (root) => {
    const outer = await openLock(root);
    using _outer = { [Symbol.dispose]: () => outer.close() };
    const checks: string[] = [];
    const release = outer.enter(() => checks.push("outer"));
    using _release = { [Symbol.dispose]: release };
    const inner = await openLock(root);
    using _inner = { [Symbol.dispose]: () => inner.close() };
    const leave = inner.enter(() => checks.push("inner"));
    using _leave = { [Symbol.dispose]: leave };
    leave();
    leave();
    inner.close();
    expect(probe(root)).toBe("busy");
    expect(checks).toEqual(["outer", "inner"]);
    release();
    release();
    expect(probe(root)).toBe("held");
  });
});

test("pathname replacement is refused by every wrapper in the process", async () => {
  await authorityFixture(async (root, path) => {
    const lock = await openLock(root);
    try {
      const exit = lock.enter(() => {});
      try {
        if (process.platform === "win32") {
          expect(() => renameSync(path, path + ".old")).toThrow(
            expect.objectContaining({ code: "EBUSY" }),
          );
          exit();
          lock.close();
        }
        renameSync(path, path + ".old");
        writeFileSync(path, "");
        await expect(openLock(root)).rejects.toMatchObject({
          error: { retry: "never" },
        });
      } finally {
        exit();
      }
    } finally {
      lock.close();
    }
  });
});

test("retained idle authority reuses its pin and still admits a peer writer", async () => {
  await authorityFixture(async (root) => {
    const retained: string[] = [];
    const first = await openLock(root, {
      retain: true,
      step: (step) => retained.push(step),
    });
    first.enter(() => {})();
    first.close();
    expect(retained).toContain("pin");
    expect(retained).not.toContain("unpin");
    const reused: string[] = [];
    const second = await openLock(root, {
      retain: true,
      step: (step) => reused.push(step),
    });
    try {
      second.enter(() => {})();
      expect(reused).not.toContain("pin");
      expect(probe(root)).toBe("held");
      second.enter(() => {})();
    } finally {
      second.close();
    }
    const release = await openLock(root);
    release.close();
  });
}, 15_000);

test("retained idle authority refuses a replaced lock file", async () => {
  await authorityFixture(async (root, path) => {
    const first = await openLock(root, { retain: true });
    first.enter(() => {})();
    first.close();
    if (process.platform === "win32") {
      try {
        expect(() => renameSync(path, path + ".old")).toThrow(
          expect.objectContaining({ code: "EBUSY" }),
        );
      } finally {
        const release = await openLock(root);
        release.close();
      }
      return;
    }
    renameSync(path, path + ".old");
    writeFileSync(path, "");
    await expect(openLock(root, { retain: true })).rejects.toMatchObject({
      error: { retry: "never" },
    });
  });
}, 15_000);

test("thenable check rolls back and the async tripwire reports a crossing", async () => {
  await authorityFixture(async (root) => {
    let crossed = 0;
    const lock = await openLock(root, { onAsync: () => crossed++ });
    try {
      const thenableCheck: () => unknown = () => Promise.resolve();
      expect(() => lock.enter(thenableCheck)).toThrow("synchronous");
      expect(probe(root)).toBe("held");
      const exit = lock.enter(() => {});
      await Promise.resolve();
      exit();
      expect(crossed).toBe(1);
      expect(probe(root)).toBe("held");
    } finally {
      lock.close();
    }
  });
});

for (const mode of ["check", "commit", "body", "poison"] as const) {
  test(`rollback failure preserves ${mode} outcome and disposes the failed connection once`, async () => {
    await authorityFixture(async (root) => {
      const fault = new Error("operation fault");
      let closes = 0;
      let fail = true;
      const lock = await openLock(root, {
        step(step) {
          if (step === "rollback" && fail) throw new Error("rollback fault");
          if (step === "close") {
            closes++;
            if (mode === "poison") throw new Error("close fault");
          }
        },
      });
      const other = await openLock(root);
      const options: StoreOpenOptions & { guard: () => () => void } = {
        path: ":memory:",
        readOnly: false,
        guard: () =>
          lock.enter(() => {
            if (mode === "check") throw fault;
          }),
      };
      const opened = await createSqliteStore(root).open(options);
      if (!opened.ok) throw new Error(opened.unavailable.reason);
      try {
        const run = () =>
          opened.handle.value.transaction(() => {
            if (mode === "body") throw fault;
            return "committed";
          });
        if (mode === "body" || mode === "check") {
          try {
            run();
            throw new Error("missing refusal");
          } catch (error) {
            expect(error).toBe(fault);
          }
        } else expect(run()).toBe("committed");
        expect(closes).toBe(1);
        if (mode === "poison") {
          const refused = {
            error: expect.objectContaining({
              code: "UNAVAILABLE",
              retry: "never",
              message: expect.stringContaining("Restart Forge") as unknown,
            }) as unknown,
          };
          expect(() => other.enter(() => {})).toThrow(
            expect.objectContaining(refused),
          );
          await expect(openLock(root)).rejects.toMatchObject(refused);
        } else {
          expect(probe(root)).toBe("held");
          fail = false;
          lock.enter(() => {})();
        }
      } finally {
        await opened.handle.close();
        other.close();
        lock.close();
      }
      expect(closes).toBe(mode === "poison" ? 1 : 2);
    });
  });
}

for (const step of ["write-pre-lock", "write-lock-attempt"] as const) {
  test(`store ${step} failure leaves authority available to a second process`, async () => {
    await authorityFixture(async (root) => {
      let armed = false;
      let entered = 0;
      const lock = await openLock(root);
      const options: StoreOpenOptions & { guard: () => () => void } = {
        path: ":memory:",
        readOnly: false,
        guard: () =>
          lock.enter(() => {
            entered++;
          }),
      };
      const result = await createSqliteStore(root, {
        step(name) {
          if (armed && name === step) throw new Error("injected");
        },
      }).open(options);
      if (!result.ok) throw new Error(result.unavailable.reason);
      try {
        const db = result.handle.value;
        armed = true;
        expect(() => db.transaction(() => {})).toThrow("injected");
        expect(entered).toBe(step === "write-pre-lock" ? 0 : 1);
        expect(probe(root)).toBe("held");
      } finally {
        await result.handle.close();
        lock.close();
      }
    });
  });
}

test.skipIf(process.platform === "win32")(
  "restore rejects lock replacement after final approval",
  async () => {
    await authorityFixture(async (root, path) => {
      const lock = await openLock(root);
      const result = await createSqliteStore(root, {
        step(name) {
          if (name !== "retained") return;
          renameSync(path, path + ".old");
          writeFileSync(path, "");
        },
      }).open({
        path: join(root, "store.sqlite"),
        readOnly: false,
        guard: () => lock.enter(() => {}),
      });
      if (!result.ok) throw new Error(result.unavailable.reason);
      const db = result.handle.value as StateImageStore;
      try {
        db.exec("CREATE TABLE evidence (value INTEGER)");
        const image = db.exportImage();
        db.exec("INSERT INTO evidence VALUES (1)");
        expect(() =>
          db.restoreImage(
            image,
            () => {},
            () => {},
            () => {},
          ),
        ).toThrow("write-authority lock is unsafe");
        renameSync(path + ".old", path);
        expect(db.all("SELECT value FROM evidence")).toHaveLength(1);
        expect(probe(root)).toBe("held");
      } finally {
        await result.handle.close();
        lock.close();
      }
    });
  },
);

test("writable transactions, get and all enter once each; observer contention skips", async () => {
  await authorityFixture(async (root) => {
    const steps: string[] = [];
    const lock = await openLock(root, { step: (step) => steps.push(step) });
    let checks = 0;
    const options: StoreOpenOptions & { guard: () => () => void } = {
      path: join(root, "state.sqlite"),
      readOnly: false,
      guard: () =>
        lock.enter(() => {
          checks++;
        }),
    };
    const result = await createSqliteStore(root).open(options);
    if (!result.ok) throw new Error(result.unavailable.reason);
    const db = result.handle.value;
    const pragmas = () => [
      db.get("PRAGMA journal_mode"),
      db.get("PRAGMA synchronous"),
    ];
    expect(checks).toBe(1);
    const before = pragmas();
    expect(before).toEqual([{ journal_mode: "delete" }, { synchronous: 2n }]);
    const child = spawn(process.execPath, argv(root, "wait"), {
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
      const start = performance.now();
      expect(() => db.withoutBusyWait!(() => db.get("SELECT 1"))).toThrow(
        expect.objectContaining(busy),
      );
      expect(performance.now() - start).toBeLessThan(1000);
      child.stdin.end("release\n");
      await done;
      steps.length = 0;
      db.transaction(() => {
        db.get("SELECT 1");
        db.all("SELECT 1");
      });
      db.get("SELECT 1");
      db.all("SELECT 1");
      expect(checks).toBe(6);
      expect(steps.filter((step) => step === "begin")).toHaveLength(3);
      expect(pragmas()).toEqual(before);
    } finally {
      child.kill();
      await done;
      await result.handle.close();
      lock.close();
    }
  });
});

for (const existing of [true, false])
  test(`unsupported lock filesystem leaves the directory untouched (exists=${existing})`, async () => {
    await authorityFixture(async (root) => {
      const directory = join(root, ".forge");
      if (!existing) rmSync(directory, { recursive: true });
      const filesystem = {
        platform: "linux",
        statfs(path: string) {
          lstatSync(path);
          return { type: 0x6969 };
        },
        realpath: (path: string) => path,
      };
      await expect(openLock(root, { filesystem })).rejects.toMatchObject({
        error: { code: "UNAVAILABLE", retry: "never" },
      });
      expect(existing ? readdirSync(directory) : readdirSync(root)).toEqual([]);
    });
  });
