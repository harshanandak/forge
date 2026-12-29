import { Database } from "bun:sqlite";
import { tmpdir } from "node:os";
import { expect, setDefaultTimeout, test } from "bun:test";
import { storageOf } from "../../../cloud/conformance/storage.ts";
import {
  DIRECTORY_SCHEMA,
  MEMBERS,
  ORG_MEMBERS,
  ORG_PROJECTS,
  ORGS,
  addOrgMember,
  assignFirstOrg,
  bindOrgProject,
  createOrg,
  memberRole,
  mintInvite,
  projectZone,
  redeemInvite,
  revokeMember,
  type FirstOrgRequest,
} from "../../../cloud/src/auth/directory.ts";
import { writableStore } from "../../../cloud/src/store.ts";
import { createSqliteStore } from "../../../src/adapters/store-sqlite/index.ts";
import type { SqlDatabase } from "../../../src/ports/store.ts";

setDefaultTimeout(5_000);

const COUNTS = "cloud_project_zones";
const ISSUER = "https://clerk.example";
const opened = (onSql: (sql: string) => void = () => undefined) => {
  const db = writableStore(
    storageOf(new Database(":memory:"), { n: 0 }, onSql).storage,
  );
  for (const sql of DIRECTORY_SCHEMA) db.run(sql);
  return db;
};
const assign = (db: SqlDatabase, over: Partial<FirstOrgRequest>, now = 1) =>
  assignFirstOrg(db, { project: "p", expectedGeneration: 0, ...over }, now);
const codeOf = (body: () => unknown): string => {
  try {
    body();
  } catch (error) {
    return (error as { error: { code: string } }).error.code;
  }
  return "accepted";
};
const rows = (db: SqlDatabase) =>
  [ORGS, ORG_PROJECTS, MEMBERS, ORG_MEMBERS].map((table) =>
    db.all(`SELECT * FROM ${table}`),
  );
const withoutGuards = (db: SqlDatabase, sql: string) => {
  const guards = db.all(
    `SELECT name, sql FROM sqlite_schema WHERE type='trigger' AND name GLOB '${COUNTS}_guard*'`,
  );
  for (const { name } of guards) db.run(`DROP TRIGGER ${String(name)}`);
  db.run(sql);
  for (const guard of guards) db.run(String(guard.sql));
};

test("a new or an existing organization is assigned once, and a replay returns the same answer without writing", () => {
  const db = opened();
  const work = createOrg(db, "work", 1).orgId;
  const created = assign(db, { createSlug: "acme" });
  expect(created).toEqual({
    project: "p",
    orgId: expect.stringMatching(/^org_/) as string,
    slug: "acme",
    assignmentGeneration: 1,
    changed: true,
  });
  const joined = assign(db, { project: "q", orgId: work });
  expect(joined).toEqual({
    project: "q",
    orgId: work,
    slug: "work",
    assignmentGeneration: 1,
    changed: true,
  });
  const before = rows(db);
  expect(before[2]).toEqual([]);
  expect(before[3]).toEqual([]);
  for (const target of [{ createSlug: "acme" }, { orgId: created.orgId }])
    expect(assign(db, target, 9)).toEqual({ ...created, changed: false });
  expect(assign(db, { project: "q", orgId: work }, 9)).toEqual({
    ...joined,
    changed: false,
  });
  expect(rows(db)).toEqual(before);
  expect(projectZone(db, "p").zoneId).toBe(created.orgId);
});

test("two concurrent requests with different targets leave one winner and no leftover organization", async () => {
  const db = opened();
  const results = await Promise.allSettled(
    ["one", "two"].map(async (createSlug) => {
      await Promise.resolve();
      return assign(db, { createSlug });
    }),
  );
  expect(results.map(({ status }) => status)).toEqual([
    "fulfilled",
    "rejected",
  ]);
  expect(results[1]).toMatchObject({
    reason: { error: { code: "INPUT_CONFLICT" } },
  });
  expect(db.all(`SELECT slug FROM ${ORGS}`)).toEqual([{ slug: "one" }]);
});

test("a failure after the organization is created leaves neither it nor the assignment", () => {
  let created = false;
  let fault = true;
  const db = opened((sql) => {
    if (sql.startsWith(`INSERT INTO ${ORGS} `)) created = true;
    if (fault && created && sql.startsWith(`INSERT INTO ${ORG_PROJECTS} `))
      throw new Error("interrupted");
  });
  expect(() => assign(db, { createSlug: "acme" })).toThrow("interrupted");
  expect(created).toBe(true);
  expect(rows(db)).toEqual([[], [], [], []]);
  fault = false;
  expect(assign(db, { createSlug: "acme" }).changed).toBe(true);
});

test("a store that refuses nested transactions assigns and replays", async () => {
  const store = await createSqliteStore(tmpdir()).open({
    path: ":memory:",
    readOnly: false,
  });
  if (!store.ok) throw new Error(store.unavailable.reason);
  const db = store.handle.value;
  db.transaction(() => {
    for (const sql of DIRECTORY_SCHEMA) db.run(sql);
  });
  for (const changed of [true, false])
    expect(assign(db, { createSlug: "acme" })).toMatchObject({
      assignmentGeneration: 1,
      changed,
    });
  await store.handle.close();
});

test("a project bound elsewhere, a taken slug, an unknown organization and a wrong generation are refused without a write", () => {
  const db = opened();
  const work = createOrg(db, "work", 1).orgId;
  assign(db, { createSlug: "acme" });
  const before = rows(db);
  for (const [over, code] of [
    [{ orgId: work }, "INPUT_CONFLICT"],
    [{ createSlug: "work" }, "INPUT_CONFLICT"],
    [{ createSlug: "fresh" }, "INPUT_CONFLICT"],
    [{ createSlug: "acme", expectedGeneration: 1 }, "INPUT_CONFLICT"],
    [{ project: "q", createSlug: "work" }, "INPUT_CONFLICT"],
    [
      { project: "q", createSlug: "new", expectedGeneration: 1 },
      "INPUT_CONFLICT",
    ],
    [{ project: "q", orgId: "org_missing" }, "NOT_FOUND"],
  ] as const) {
    expect(codeOf(() => assign(db, over))).toBe(code);
    expect(rows(db)).toEqual(before);
  }
});

test("bad input is refused", () => {
  const db = opened();
  for (const over of [
    {},
    { createSlug: "acme", orgId: "org_x" },
    { createSlug: "Acme" },
    { createSlug: "" },
    { createSlug: 7 },
    { createSlug: null, orgId: "org_x" },
    { orgId: " " },
    { orgId: 7 },
    { createSlug: "acme", project: "" },
    { createSlug: "acme", project: "a/b" },
    { createSlug: "acme", expectedGeneration: undefined },
    { createSlug: "acme", expectedGeneration: "0" },
    { createSlug: "acme", expectedGeneration: -1 },
    { createSlug: "acme", expectedGeneration: 0.5 },
  ])
    expect([over, codeOf(() => assign(db, over))]).toEqual([
      over,
      "INPUT_INVALID",
    ]);
  expect(rows(db)).toEqual([[], [], [], []]);
});

test("a project that was moved or unbound cannot be assigned again", () => {
  const db = opened();
  const home = assign(db, { createSlug: "home" }).orgId;
  const away = createOrg(db, "away", 1).orgId;
  bindOrgProject(db, away, "p", 2);
  expect(codeOf(() => assign(db, { orgId: home }))).toBe("INPUT_CONFLICT");
  expect(assign(db, { orgId: away })).toMatchObject({
    assignmentGeneration: 2,
    changed: false,
  });
  db.run(`DELETE FROM ${ORG_PROJECTS}`);
  for (const target of [
    { orgId: away },
    { orgId: home },
    { createSlug: "new" },
  ])
    expect(codeOf(() => assign(db, target))).toBe("INPUT_CONFLICT");
  expect(db.all(`SELECT * FROM ${ORG_PROJECTS}`)).toEqual([]);
});

test("members of the organization gain access while a direct revocation and a direct role still win", async () => {
  const db = opened();
  const orgId = createOrg(db, "work", 1).orgId;
  const person = (subject: string) => ({ issuer: ISSUER, subject });
  for (const subject of ["revoked", "direct", "inherited"])
    await addOrgMember(db, orgId, person(subject), "admin", 1);
  for (const subject of ["revoked", "direct"]) {
    const { secret } = await mintInvite(db, "p", "viewer", 1000, 1);
    await redeemInvite(db, secret, person(subject), 2);
  }
  revokeMember(db, "p", ISSUER, "revoked", 3);
  const role = (subject: string) => memberRole(db, "p", ISSUER, subject);
  expect(role("inherited")).toBeUndefined();
  const before = rows(db);
  assign(db, { orgId }, 4);
  expect(rows(db).slice(2)).toEqual(before.slice(2));
  expect(role("revoked")).toBeUndefined();
  expect(role("direct")).toBe("viewer");
  expect(role("inherited")).toBe("admin");
});

test("damaged directory data is unavailable and never repaired", () => {
  for (const [damage, unbound] of [
    [`UPDATE ${ORGS} SET slug='Not A Slug'`],
    [`DELETE FROM ${ORGS}`],
    [`UPDATE ${COUNTS} SET generation=0`],
    [`DELETE FROM ${COUNTS}`],
    [`DROP TRIGGER ${COUNTS}_count_insert`],
    [`UPDATE ${COUNTS} SET generation='x'`, true],
  ] as const) {
    const db = opened();
    const { orgId } = assign(db, { createSlug: "acme" });
    if (unbound) db.run(`DELETE FROM ${ORG_PROJECTS}`);
    withoutGuards(db, damage);
    const before = rows(db);
    for (const target of [{ createSlug: "acme" }, { orgId }])
      expect([damage, codeOf(() => assign(db, target))]).toEqual([
        damage,
        "UNAVAILABLE",
      ]);
    expect(rows(db)).toEqual(before);
  }
  const db = opened();
  const { orgId } = createOrg(db, "acme", 1);
  db.run(`UPDATE ${ORGS} SET slug='Not A Slug'`);
  expect(codeOf(() => assign(db, { orgId }))).toBe("UNAVAILABLE");
});
