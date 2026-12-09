import { expect, test } from "bun:test";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { ProjectStore } from "../../src/serve/project-store.ts";
import { Registry } from "../../src/serve/registry.ts";
import { makeDatabase, makeOpener, type TestDatabase } from "./support.ts";

const setup = (closeDb?: (db: TestDatabase) => void) => {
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

test("open closes the database when the WAL pragma fails", async () => {
  const closed: TestDatabase[] = [];
  const registry = new Registry(makeDatabase());
  registry.init();
  registry.register("proj", "/data/proj.sqlite", 1);
  const db = makeDatabase();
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
