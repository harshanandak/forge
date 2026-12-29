import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { ProjectStore } from "../../src/serve/project-store.ts";
import { Registry } from "../../src/serve/registry.ts";
import { makeDatabase, makeOpener, type TestDatabase } from "./support.ts";

const setup = (closeDb?: (db: TestDatabase) => Promise<void> | void) => {
  const registry = new Registry(makeDatabase());
  registry.init();
  registry.register("proj", "/data/proj.sqlite", 1);
  registry.register("other", "/data/other.sqlite", 1);
  const opener = makeOpener();
  const projects = new ProjectStore(registry, "/data", opener.open, (db) =>
    closeDb?.(db as TestDatabase),
  );
  return { registry, opener, projects };
};

test("closeAll checkpoints and closes every handle when one checkpoint fails", async () => {
  const closed: TestDatabase[] = [];
  const { opener, projects } = setup((db) => {
    closed.push(db);
    db.close();
  });
  await projects.open("proj");
  await projects.open("other");
  const projDb = opener.byPath.get("/data/proj.sqlite")!;
  const otherDb = opener.byPath.get("/data/other.sqlite")!;
  const originalExec = projDb.exec.bind(projDb);
  projDb.exec = (sql: string) => {
    if (sql.includes("wal_checkpoint")) throw new Error("checkpoint failed");
    originalExec(sql);
  };
  let caught: unknown;
  try {
    await projects.closeAll();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  expect((caught as Error).message).toBe("checkpoint failed");
  expect(closed).toContain(projDb);
  expect(closed).toContain(otherDb);
  expect(
    otherDb.execLog.some((sql) => sql.includes("wal_checkpoint(TRUNCATE)")),
  ).toBeTrue();
}, 30_000);

test("closeAll aggregates failures after attempting every handle", async () => {
  const checkpointError = new Error("checkpoint failed");
  const closeError = new Error("close failed");
  const { opener, projects } = setup((db) => {
    if (opener.byPath.get("/data/other.sqlite") === db) throw closeError;
    db.close();
  });
  await projects.open("proj");
  await projects.open("other");
  const projDb = opener.byPath.get("/data/proj.sqlite")!;
  const originalExec = projDb.exec.bind(projDb);
  projDb.exec = (sql: string) => {
    if (sql.includes("wal_checkpoint")) throw checkpointError;
    originalExec(sql);
  };
  let caught: unknown;
  try {
    await projects.closeAll();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(AggregateError);
  expect((caught as AggregateError).errors).toEqual([
    checkpointError,
    closeError,
  ]);
}, 30_000);

test("closeAll retry closes only the handles whose first close failed", async () => {
  const closed: TestDatabase[] = [];
  let failProjClose = true;
  const { opener, projects } = setup((db) => {
    closed.push(db);
    if (failProjClose && opener.byPath.get("/data/proj.sqlite") === db)
      throw new Error("close failed");
    db.close();
  });
  await projects.open("proj");
  await projects.open("other");
  const projDb = opener.byPath.get("/data/proj.sqlite")!;
  const otherDb = opener.byPath.get("/data/other.sqlite")!;
  let caught: unknown;
  try {
    await projects.closeAll();
  } catch (error) {
    caught = error;
  }
  expect((caught as Error).message).toBe("close failed");
  expect(closed).toContain(otherDb);
  failProjClose = false;
  await projects.closeAll();
  expect(closed.filter((db) => db === otherDb)).toHaveLength(1);
  expect(closed.filter((db) => db === projDb)).toHaveLength(2);
  expect(
    projDb.execLog.filter((sql) => sql.includes("wal_checkpoint(TRUNCATE)")),
  ).toHaveLength(2);
}, 30_000);

test("closeAll retry re-checkpoints a handle whose checkpoint and close failed", async () => {
  const closed: TestDatabase[] = [];
  let failProjClose = true;
  const { opener, projects } = setup((db) => {
    closed.push(db);
    if (failProjClose && opener.byPath.get("/data/proj.sqlite") === db)
      throw new Error("close failed");
    db.close();
  });
  await projects.open("proj");
  await projects.open("other");
  const projDb = opener.byPath.get("/data/proj.sqlite")!;
  const otherDb = opener.byPath.get("/data/other.sqlite")!;
  let failCheckpoint = true;
  const originalExec = projDb.exec.bind(projDb);
  projDb.exec = (sql: string) => {
    if (failCheckpoint && sql.includes("wal_checkpoint"))
      throw new Error("checkpoint failed");
    originalExec(sql);
  };
  let caught: unknown;
  try {
    await projects.closeAll();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(AggregateError);
  failCheckpoint = false;
  failProjClose = false;
  await projects.closeAll();
  expect(closed.filter((db) => db === otherDb)).toHaveLength(1);
  expect(closed.filter((db) => db === projDb)).toHaveLength(2);
  expect(
    otherDb.execLog.filter((sql) => sql.includes("wal_checkpoint(TRUNCATE)")),
  ).toHaveLength(1);
}, 30_000);

test("a concurrent second closeAll awaits the in-flight close", async () => {
  const closed: TestDatabase[] = [];
  let releaseClose: (() => void) | undefined;
  const gate = new Promise<void>((resolveGate) => {
    releaseClose = resolveGate;
  });
  const { projects } = setup((db) => {
    closed.push(db);
    return gate.then(() => db.close());
  });
  await projects.open("proj");
  await projects.open("other");
  const first = projects.closeAll();
  const second = projects.closeAll();
  expect(second).toBe(first);
  releaseClose?.();
  await Promise.all([first, second]);
  expect(closed).toHaveLength(2);
}, 30_000);

test("closeAll after a successful closeAll does not close handles again", async () => {
  const closed: TestDatabase[] = [];
  const { projects } = setup((db) => {
    closed.push(db);
    db.close();
  });
  await projects.open("proj");
  await projects.closeAll();
  await projects.closeAll();
  expect(closed).toHaveLength(1);
}, 30_000);

const busyTimeoutOf = (db: TestDatabase): number =>
  Number(db.get("PRAGMA busy_timeout")?.timeout);

test("open closes the database when the WAL pragma fails", async () => {
  const closed: TestDatabase[] = [];
  const registry = new Registry(makeDatabase());
  registry.init();
  registry.register("proj", "/data/proj.sqlite", 1);
  const db = makeDatabase();
  db.exec("PRAGMA busy_timeout=1234");
  const originalExec = db.exec.bind(db);
  db.exec = (sql: string) => {
    if (sql.includes("journal_mode=WAL")) throw new Error("wal failed");
    originalExec(sql);
  };
  const projects = new ProjectStore(
    registry,
    "/data",
    () => Promise.resolve(db),
    (candidate) => {
      closed.push(candidate as TestDatabase);
    },
  );
  let caught: unknown;
  try {
    await projects.open("proj");
  } catch (error) {
    caught = error;
  }
  expect((caught as Error).message).toBe("wal failed");
  expect(closed).toEqual([db]);
  expect(busyTimeoutOf(db)).toBe(1_234);
}, 30_000);

const openWhileLocked = async (
  busyTimeoutMs: number,
  releaseAfterRefusals: number,
) => {
  const dir = mkdtempSync(join(tmpdir(), "forge-serve-busy-"));
  const path = join(dir, "proj.sqlite");
  const registry = new Registry(makeDatabase());
  registry.init();
  registry.register("proj", path, 1);
  const holder = makeDatabase(path);
  holder.exec("BEGIN IMMEDIATE");
  const db = makeDatabase(path);
  db.exec(`PRAGMA busy_timeout=${busyTimeoutMs}`);
  const originalExec = db.exec.bind(db);
  let refusals = 0;
  db.exec = (sql: string) => {
    try {
      originalExec(sql);
    } catch (error) {
      refusals += 1;
      if (refusals === releaseAfterRefusals) holder.exec("COMMIT");
      throw error;
    }
  };
  const timeoutsAtClose: number[] = [];
  const projects = new ProjectStore(
    registry,
    dir,
    () => Promise.resolve(db),
    () => {
      timeoutsAtClose.push(busyTimeoutOf(db));
      db.close();
    },
  );
  try {
    await projects.open("proj");
    const journal = db.get("PRAGMA journal_mode")?.journal_mode;
    return { refusals, journal, busyTimeoutMs: busyTimeoutOf(db) };
  } catch (error) {
    if (!(error instanceof ForgeFailure)) throw error;
    return { error: error.error, timeoutsAtClose };
  } finally {
    await projects.closeAll();
    holder.close();
    rmSync(dir, { recursive: true, force: true });
  }
};

test("open waits for another connection that refuses the WAL switch at once", async () => {
  expect(await openWhileLocked(5_000, 2)).toEqual({
    refusals: 2,
    journal: "wal",
    busyTimeoutMs: 5_000,
  });
}, 30_000);

test("open says the database is busy when the other connection never lets go", async () => {
  expect(await openWhileLocked(200, Infinity)).toEqual({
    error: {
      code: "UNAVAILABLE",
      message:
        "The Serve database is busy in another Forge process; run the command again",
      retry: "safe",
    },
    timeoutsAtClose: [200],
  });
}, 30_000);

test("open closes the database when sealing the project fails", async () => {
  const closed: TestDatabase[] = [];
  const registry = new Registry(makeDatabase());
  registry.init();
  registry.register("proj", "/data/proj.sqlite", 1);
  registry.sealFor = () => {
    throw new Error("seal failed");
  };
  const db = makeDatabase();
  const projects = new ProjectStore(
    registry,
    "/data",
    () => Promise.resolve(db),
    (candidate) => {
      closed.push(candidate as TestDatabase);
    },
  );
  let caught: unknown;
  try {
    await projects.open("proj");
  } catch (error) {
    caught = error;
  }
  expect((caught as Error).message).toBe("seal failed");
  expect(closed).toEqual([db]);
}, 30_000);

test("open and pathFor refuse uppercase project ids so Proj and proj cannot share a file", async () => {
  const { projects } = setup((db) => db.close());
  for (const bad of ["Proj", "PROJ", "aB"]) {
    let openCode = "";
    try {
      await projects.open(bad);
    } catch (error) {
      openCode = error instanceof ForgeFailure ? error.error.code : "other";
    }
    expect(openCode).toBe("INPUT_INVALID");
    let pathCode = "";
    try {
      projects.pathFor(bad);
    } catch (error) {
      pathCode = error instanceof ForgeFailure ? error.error.code : "other";
    }
    expect(pathCode).toBe("INPUT_INVALID");
  }
  expect(projects.pathFor("proj")).toBe(join("/data", "proj.sqlite"));
}, 30_000);

test("open rejects after closeAll has started", async () => {
  const { projects } = setup((db) => db.close());
  await projects.open("proj");
  await projects.closeAll();
  let caught: unknown;
  try {
    await projects.open("other");
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ForgeFailure);
  expect((caught as ForgeFailure).error.code).toBe("UNAVAILABLE");
}, 30_000);

test("two first opens of a real file prepare it once and later checks reuse it", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-project-store-"));
  const registry = new Registry(makeDatabase());
  registry.init();
  const path = join(root, "proj.sqlite");
  registry.register("proj", path, 1);
  registry.sealFor("proj");
  makeDatabase(path).close();
  const writable: TestDatabase[] = [];
  let checks = 0;
  const projects = new ProjectStore(
    registry,
    root,
    (target) => {
      const db = makeDatabase(target);
      writable.push(db);
      return Promise.resolve(db);
    },
    (db) => (db as TestDatabase).close(),
    (target) => {
      checks += 1;
      return Promise.resolve(makeDatabase(target));
    },
  );
  try {
    expect(projects.opened("proj")).toBeUndefined();
    const first = await Promise.all(
      [1, 2].map(async (value) => {
        expect(
          await projects.inspect("proj", () => Promise.resolve(value)),
        ).toBe(value);
        return projects.open("proj");
      }),
    );
    expect(first[0]).toBe(first[1]);
    expect(writable).toHaveLength(1);
    expect(
      writable[0]!.execLog.filter((sql) => sql.includes("journal_mode=WAL")),
    ).toHaveLength(1);
    expect(await projects.opened("proj")).toBe(first[0]);
    expect(checks).toBe(2);
  } finally {
    await projects.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("inspect finds nothing without a file, a seal or a way to open read-only", async () => {
  const { registry, projects } = setup();
  const unreachable = () => Promise.reject(new Error("Unexpected check"));
  registry.sealFor("proj");
  expect(await projects.inspect("proj", unreachable)).toBeUndefined();
  const absent = new ProjectStore(
    registry,
    "/data",
    unreachable,
    undefined,
    () => Promise.resolve(undefined),
  );
  expect(await absent.inspect("proj", unreachable)).toBeUndefined();
  expect(await absent.inspect("ghost", unreachable)).toBeUndefined();
  expect(registry.existingSeal("ghost")).toBeUndefined();
}, 30_000);

test("closeAll waits for a running check to close its database", async () => {
  const { registry } = setup();
  registry.sealFor("proj");
  const events: string[] = [];
  const projects = new ProjectStore(
    registry,
    "/data",
    () => Promise.reject(new Error("Unexpected open")),
    () => {
      events.push("closed");
    },
    () => Promise.resolve(makeDatabase()),
  );
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const checking = projects.inspect("proj", () => {
    started.resolve();
    return finish.promise;
  });
  await started.promise;
  const closing = projects.closeAll().then(() => events.push("done"));
  await Bun.sleep(5);
  finish.resolve();
  await Promise.all([checking, closing]);
  expect(events).toEqual(["closed", "done"]);
}, 30_000);
