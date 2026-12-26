import { expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storageOf } from "../../cloud/conformance/storage.ts";
import * as directory from "../../cloud/src/auth/directory.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { hasV2Data } from "../../cloud/src/v3-store.ts";
import {
  issueBinding,
  possessionBytes,
  verifyBinding,
} from "../../cloud/src/v3-binding.ts";
import { createSqliteStore } from "../../src/adapters/store-sqlite/index.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";

setDefaultTimeout(5000);
const {
  DIRECTORY_SCHEMA,
  ORG_PROJECTS,
  bindOrgProject,
  createOrg,
  projectZone,
  upgradeProjectZones,
} = directory;
const OLD_TABLE = `CREATE TABLE ${ORG_PROJECTS} (project TEXT PRIMARY KEY, org_id TEXT NOT NULL, added_at INTEGER NOT NULL)`;
const OLD_WORKER_MOVE = `INSERT INTO ${ORG_PROJECTS} (project, org_id, added_at) VALUES (?, ?, ?) ON CONFLICT(project) DO UPDATE SET org_id=excluded.org_id, added_at=excluded.added_at`;
const COUNTS = "cloud_project_zones";
const REPLACE = `INSERT OR REPLACE INTO ${ORG_PROJECTS} (project, org_id, added_at) VALUES (?, ?, ?)`;
const INSERT = `INSERT INTO ${ORG_PROJECTS} (project, org_id, added_at) VALUES (?, ?, ?)`;
const REFUSED = "Zone generation is damaged";
const REFUSED_BIND = "The project move count refused this change";
const DAMAGED = ["x", 1.5, 0, -1, 2 ** 53];

const emptyDatabase = () =>
  writableStore(storageOf(new Database(":memory:")).storage);
const applySchema = (db: SqlDatabase) =>
  db.transaction(() => {
    for (const statement of DIRECTORY_SCHEMA) db.run(statement);
  });
const directoryWith = (db: SqlDatabase) => {
  applySchema(db);
  return {
    db,
    personal: createOrg(db, "personal-ada", 1).orgId,
    work: createOrg(db, "work-acme", 1).orgId,
  };
};
const storedRow = (db: SqlDatabase) =>
  db.get(`SELECT * FROM ${ORG_PROJECTS} WHERE project='p'`);
const storedCount = (db: SqlDatabase) =>
  db.get(`SELECT * FROM ${COUNTS} WHERE project='p'`);
const countParts = (db: SqlDatabase) =>
  db.all(
    `SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name GLOB '${COUNTS}*' ORDER BY name`,
  );
const withoutGuards = (db: SqlDatabase, body: () => void) => {
  const guards = countParts(db).filter(
    ({ type, tbl_name }) => type === "trigger" && tbl_name === COUNTS,
  );
  for (const { name } of guards) db.run(`DROP TRIGGER ${String(name)}`);
  body();
  for (const { sql } of guards) db.run(String(sql));
};
const codeOf = (body: () => unknown): string => {
  try {
    body();
  } catch (error) {
    return (error as { error: { code: string } }).error.code;
  }
  return "accepted";
};
const keys = async () =>
  (await crypto.subtle.generateKey("Ed25519", false, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;

async function enrolledDevice(db: SqlDatabase) {
  const issuer = await keys();
  const device = await keys();
  const spent: string[] = [];
  const issue = async (nonce: string, zone = projectZone(db, "p")) => {
    const issued = await issueBinding(
      {
        issuer: "issuer",
        kid: "k",
        origin: "https://forge.example",
        project: "p",
        projectId: "pid",
        zoneId: zone.zoneId,
        assignmentGeneration: zone.assignmentGeneration,
        deviceId: "d",
        principalId: "u",
        credentialId: "c",
        deviceKeyId: "dk",
        iat: 100,
        exp: 200,
      },
      issuer.privateKey,
    );
    if (!issued.ok) throw new Error(issued.code);
    const signature = new Uint8Array(
      await crypto.subtle.sign(
        "Ed25519",
        device.privateKey,
        possessionBytes(issued.value.binding, nonce),
      ),
    );
    return { signed: issued.value, proof: { nonce, signature } };
  };
  const verify = async (
    {
      signed,
      proof,
    }: Pick<Awaited<ReturnType<typeof issue>>, "signed"> &
      Partial<Awaited<ReturnType<typeof issue>>>,
    zone = projectZone(db, "p"),
    nowSeconds = 100,
  ) => {
    const result = await verifyBinding(signed, {
      pins: new Map([["issuer", new Map([["k", issuer.publicKey]])]]),
      audience: {
        origin: "https://forge.example",
        project: "p",
        projectId: "pid",
      },
      zone,
      nowSeconds,
      enrolled: { deviceId: "d", deviceKeyId: "dk", key: device.publicKey },
      nonces: {
        consumeOnce: (nonce) => {
          if (spent.includes(nonce)) return Promise.resolve(false);
          spent.push(nonce);
          return Promise.resolve(true);
        },
      },
      ...(proof === undefined ? {} : { proof }),
    });
    return result.ok ? "accepted" : result.code;
  };
  return { issue, verify, spent };
}

test("a proof from before the move is refused and a current proof still works", async () => {
  const { db, personal, work } = directoryWith(emptyDatabase());
  bindOrgProject(db, personal, "p", 1);
  const { issue, verify, spent } = await enrolledDevice(db);
  const before = await issue("before");
  bindOrgProject(db, work, "p", 2);
  expect(await verify(before)).toBe("BINDING_ZONE");
  expect(spent).toEqual([]);
  expect(await verify(await issue("after"))).toBe("accepted");
});

test("after a move away and back the count alone refuses the first proof and leaves its nonce unspent, for personal and work organisations alike", async () => {
  const { db, personal, work } = directoryWith(emptyDatabase());
  for (const [home, away] of [
    [personal, work],
    [work, personal],
  ] as const) {
    bindOrgProject(db, home, "p", 1);
    const start = projectZone(db, "p").assignmentGeneration;
    const { issue, verify, spent } = await enrolledDevice(db);
    const first = await issue("first");
    bindOrgProject(db, away, "p", 2);
    bindOrgProject(db, home, "p", 3);
    expect(projectZone(db, "p")).toEqual({
      zoneId: home,
      assignmentGeneration: start + 2,
    });
    expect(await verify(first)).toBe("BINDING_ZONE");
    expect(spent).toEqual([]);
    expect(await verify(await issue("second"))).toBe("accepted");
    expect(spent).toEqual(["second"]);
  }
});

test("the same organisation again changes nothing and keeps proofs valid", async () => {
  const { db, personal } = directoryWith(emptyDatabase());
  bindOrgProject(db, personal, "p", 1);
  const { issue, verify } = await enrolledDevice(db);
  const proof = await issue("n");
  const row = storedRow(db);
  bindOrgProject(db, personal, "p", 2);
  expect(storedRow(db)).toEqual(row);
  expect(await verify(proof)).toBe("accepted");
});

test("a missing or damaged current generation from the caller is refused before the nonce", async () => {
  const { db, personal } = directoryWith(emptyDatabase());
  bindOrgProject(db, personal, "p", 1);
  const { issue, verify, spent } = await enrolledDevice(db);
  const proof = await issue("n");
  for (const value of [undefined, null, ...DAMAGED])
    expect(
      await verify(proof, {
        zoneId: personal,
        assignmentGeneration: value as number,
      }),
    ).toBe("BINDING_ZONE");
  const zero = { zoneId: personal, assignmentGeneration: 0 };
  expect(await verify(await issue("zero", zero), zero)).toBe("BINDING_ZONE");
  expect(spent).toEqual([]);
});

test("a project without an organisation is refused", () => {
  const { db, personal } = directoryWith(emptyDatabase());
  expect(codeOf(() => projectZone(db, "p"))).toBe("UNAVAILABLE");
  bindOrgProject(db, personal, "other", 1);
  expect(codeOf(() => projectZone(db, "p"))).toBe("NOT_FOUND");
});

test("an old database upgrades, upgrades twice and refuses reads until then", () => {
  const db = emptyDatabase();
  db.run(OLD_TABLE);
  const { personal, work } = directoryWith(db);
  db.run(OLD_WORKER_MOVE, ["p", personal, 1]);
  expect(codeOf(() => projectZone(db, "p"))).toBe("UNAVAILABLE");
  upgradeProjectZones(db);
  expect(projectZone(db, "p").assignmentGeneration).toBe(1);
  bindOrgProject(db, work, "p", 2);
  applySchema(db);
  upgradeProjectZones(db);
  expect(projectZone(db, "p").assignmentGeneration).toBe(2);
});

test("an older Worker's overwrite still counts moves after the upgrade", async () => {
  const { db, personal, work } = directoryWith(emptyDatabase());
  bindOrgProject(db, personal, "p", 1);
  const { issue, verify, spent } = await enrolledDevice(db);
  const first = await issue("first");
  db.run(OLD_WORKER_MOVE, ["p", personal, 2]);
  expect(projectZone(db, "p").assignmentGeneration).toBe(1);
  db.run(OLD_WORKER_MOVE, ["p", work, 3]);
  db.run(OLD_WORKER_MOVE, ["p", personal, 4]);
  expect(await verify(first)).toBe("BINDING_ZONE");
  expect(spent).toEqual([]);
});

test("a failed move rolls back the organisation and the generation together", () => {
  const { db, personal, work } = directoryWith(emptyDatabase());
  bindOrgProject(db, personal, "p", 1);
  expect(() =>
    db.transaction(() => {
      bindOrgProject(db, work, "p", 2);
      throw new Error("later failure");
    }),
  ).toThrow("later failure");
  expect(projectZone(db, "p")).toEqual({
    zoneId: personal,
    assignmentGeneration: 1,
  });
});

test("a damaged generation is refused by the read and by every move, never repaired", () => {
  for (const damaged of DAMAGED) {
    const { db, personal, work } = directoryWith(emptyDatabase());
    bindOrgProject(db, personal, "p", 1);
    withoutGuards(db, () =>
      db.run(`UPDATE ${COUNTS} SET generation=?`, [damaged]),
    );
    const before = [storedRow(db), storedCount(db)];
    expect(codeOf(() => projectZone(db, "p"))).toBe("UNAVAILABLE");
    for (const org of [personal, work])
      expect(codeOf(() => bindOrgProject(db, org, "p", 2))).toBe("UNAVAILABLE");
    for (const move of [OLD_WORKER_MOVE, REPLACE])
      expect(() => db.run(move, ["p", work, 2])).toThrow(REFUSED);
    expect([storedRow(db), storedCount(db)]).toEqual(before);
  }
});

const DELETE_THEN_INSERT = (db: SqlDatabase, org: string) => {
  db.run(`DELETE FROM ${ORG_PROJECTS} WHERE project='p'`);
  db.run(INSERT, ["p", org, 2]);
};
for (const [name, move] of [
  [
    "INSERT OR REPLACE",
    (db: SqlDatabase, org: string) => void db.run(REPLACE, ["p", org, 2]),
  ],
  ["DELETE then INSERT", DELETE_THEN_INSERT],
] as const)
  test(`a move by ${name} is counted`, async () => {
    const { db, personal, work } = directoryWith(emptyDatabase());
    bindOrgProject(db, personal, "p", 1);
    const { issue, verify, spent } = await enrolledDevice(db);
    const first = await issue("first");
    move(db, personal);
    expect(projectZone(db, "p").assignmentGeneration).toBe(1);
    move(db, work);
    expect(projectZone(db, "p")).toEqual({
      zoneId: work,
      assignmentGeneration: 2,
    });
    move(db, personal);
    expect(projectZone(db, "p")).toEqual({
      zoneId: personal,
      assignmentGeneration: 3,
    });
    expect(await verify(first)).toBe("BINDING_ZONE");
    expect(spent).toEqual([]);
  });

test("a direct write to the count is refused", () => {
  const { db, personal, work } = directoryWith(emptyDatabase());
  for (const org of [personal, work, personal]) bindOrgProject(db, org, "p", 1);
  const attempts = (org: string) => [
    `UPDATE ${COUNTS} SET generation=1`,
    `UPDATE ${COUNTS} SET generation=generation+1`,
    `UPDATE OR IGNORE ${COUNTS} SET generation=generation-1`,
    `UPDATE OR REPLACE ${COUNTS} SET project='q'`,
    `UPDATE ${COUNTS} SET org_id='${work}', generation=generation+1`,
    `DELETE FROM ${COUNTS}`,
    `INSERT OR REPLACE INTO ${COUNTS} (project, org_id, generation) VALUES ('p', '${org}', 1)`,
    `INSERT INTO ${COUNTS} (project, org_id, generation) VALUES ('p', '${org}', 1) ON CONFLICT(project) DO UPDATE SET generation=1`,
    `INSERT INTO ${COUNTS} (project, org_id, generation) VALUES ('q', '${org}', 1)`,
  ];
  const count = storedCount(db);
  expect(count).toEqual({ project: "p", org_id: personal, generation: 3 });
  for (const sql of attempts(personal))
    expect(() => db.run(sql)).toThrow(REFUSED);
  db.run(`DELETE FROM ${ORG_PROJECTS}`);
  for (const sql of attempts(personal))
    expect(() => db.run(sql)).toThrow(REFUSED);
  expect(storedCount(db)).toEqual(count);
  bindOrgProject(db, work, "p", 2);
  expect(projectZone(db, "p").assignmentGeneration).toBe(4);
});

const expectRefused = (db: SqlDatabase, org: string) => {
  expect(codeOf(() => projectZone(db, "p"))).toBe("UNAVAILABLE");
  expect(codeOf(() => upgradeProjectZones(db))).toBe("UNAVAILABLE");
  expect(codeOf(() => bindOrgProject(db, org, "p", 2))).toBe("UNAVAILABLE");
  expect(codeOf(() => projectZone(db, "p"))).toBe("UNAVAILABLE");
};
const upgraded = () => {
  const made = directoryWith(emptyDatabase());
  bindOrgProject(made.db, made.personal, "p", 1);
  return made;
};
const TRIGGERS = [
  "count_insert",
  "count_update",
  "guard_delete",
  "guard_insert",
  "guard_project_delete",
  "guard_project_insert",
  "guard_project_update",
  "guard_update",
];

test("a trigger with the right name and different SQL is refused", () => {
  const { db } = upgraded();
  expect(
    countParts(db)
      .filter(({ type }) => type === "trigger")
      .map(({ name }) => name),
  ).toEqual(TRIGGERS.map((name) => `${COUNTS}_${name}`));
  for (const name of TRIGGERS) {
    const { db, personal } = upgraded();
    db.run(`DROP TRIGGER ${COUNTS}_${name}`);
    db.run(
      `CREATE TRIGGER ${COUNTS}_${name} AFTER UPDATE OF org_id ON ${ORG_PROJECTS} BEGIN SELECT 1; END`,
    );
    expectRefused(db, personal);
  }
});

test("a half-finished upgrade is refused until it is complete", () => {
  for (const name of TRIGGERS) {
    const { db, personal } = upgraded();
    db.run(`DROP TRIGGER ${COUNTS}_${name}`);
    expectRefused(db, personal);
  }
  const noTable = upgraded();
  noTable.db.run(`DROP TABLE ${COUNTS}`);
  expectRefused(noTable.db, noTable.personal);

  const noRows = upgraded();
  withoutGuards(noRows.db, () => noRows.db.run(`DELETE FROM ${COUNTS}`));
  expect(codeOf(() => projectZone(noRows.db, "p"))).toBe("UNAVAILABLE");
  expect(codeOf(() => bindOrgProject(noRows.db, noRows.personal, "p", 2))).toBe(
    "UNAVAILABLE",
  );
});

test("an interrupted upgrade leaves nothing behind and can run again", () => {
  let interrupt = false;
  const db = writableStore(
    storageOf(new Database(":memory:"), { n: 0 }, (sql) => {
      if (interrupt && sql.startsWith(`INSERT INTO ${COUNTS} `))
        throw new Error("interrupted");
    }).storage,
  );
  db.run(OLD_TABLE);
  const { personal } = directoryWith(db);
  db.run(OLD_WORKER_MOVE, ["p", personal, 1]);
  interrupt = true;
  expect(() => upgradeProjectZones(db)).toThrow("interrupted");
  interrupt = false;
  expect(countParts(db)).toEqual([]);
  expect(codeOf(() => projectZone(db, "p"))).toBe("UNAVAILABLE");
  upgradeProjectZones(db);
  expect(projectZone(db, "p")).toEqual({
    zoneId: personal,
    assignmentGeneration: 1,
  });
});

test("a count at MAX_SAFE_INTEGER refuses the next move and leaves the row unchanged", () => {
  const { db, personal, work } = upgraded();
  withoutGuards(db, () =>
    db.run(`UPDATE ${COUNTS} SET generation=${Number.MAX_SAFE_INTEGER}`),
  );
  const before = [storedRow(db), storedCount(db)];
  expect(projectZone(db, "p").assignmentGeneration).toBe(
    Number.MAX_SAFE_INTEGER,
  );
  expect(codeOf(() => bindOrgProject(db, work, "p", 2))).toBe("UNAVAILABLE");
  expect(() => bindOrgProject(db, work, "p", 2)).toThrow(REFUSED_BIND);
  for (const move of [OLD_WORKER_MOVE, REPLACE])
    expect(() => db.run(move, ["p", work, 2])).toThrow(REFUSED);
  expect([storedRow(db), storedCount(db)]).toEqual(before);
  bindOrgProject(db, personal, "p", 3);
  expect([storedRow(db), storedCount(db)]).toEqual(before);
  db.run(`DELETE FROM ${ORG_PROJECTS}`);
  expect(codeOf(() => bindOrgProject(db, work, "p", 4))).toBe("UNAVAILABLE");
  expect(storedRow(db)).toBeUndefined();
  expect(storedCount(db)).toEqual(before[1]);
});

test("an old row that cannot be counted refuses the bind as unavailable and upgrades nothing", () => {
  const { db, personal } = directoryWith(emptyDatabase());
  db.run(INSERT, [null, personal, 1]);
  expect(codeOf(() => bindOrgProject(db, personal, "p", 2))).toBe(
    "UNAVAILABLE",
  );
  expect(countParts(db)).toEqual([]);
  expect(storedRow(db)).toBeUndefined();
});

test("the store that refuses nested transactions binds, moves, moves back and upgrades again", async () => {
  const opened = await createSqliteStore(tmpdir()).open({
    path: ":memory:",
    readOnly: false,
  });
  if (!opened.ok) throw new Error(opened.unavailable.reason);
  const { db, personal, work } = directoryWith(opened.handle.value);
  for (const [zoneId, assignmentGeneration] of [
    [personal, 1],
    [personal, 1],
    [work, 2],
    [personal, 3],
  ] as const) {
    bindOrgProject(db, zoneId, "p", assignmentGeneration);
    upgradeProjectZones(db);
    upgradeProjectZones(db);
    expect(projectZone(db, "p")).toEqual({ zoneId, assignmentGeneration });
  }
  await opened.handle.close();
});

const everything = (db: SqlDatabase) =>
  [ORG_PROJECTS, COUNTS].map((table) =>
    db.all(`SELECT * FROM ${table} ORDER BY project`),
  );

test("renaming a project's row is refused, so a move cannot hide under another name", () => {
  const { db, personal, work } = upgraded();
  db.run(INSERT, ["spare", work, 1]);
  const before = everything(db);
  for (const sql of [
    `UPDATE ${ORG_PROJECTS} SET project='away' WHERE project='p'`,
    `UPDATE OR IGNORE ${ORG_PROJECTS} SET project='away' WHERE project='p'`,
    `UPDATE ${ORG_PROJECTS} SET project=NULL WHERE project='p'`,
    `UPDATE OR REPLACE ${ORG_PROJECTS} SET project='p' WHERE project='spare'`,
  ]) {
    expect(() => db.run(sql)).toThrow(REFUSED);
    expect(everything(db)).toEqual(before);
  }
  for (const org of [work, personal])
    db.run(`UPDATE ${ORG_PROJECTS} SET org_id=? WHERE project='p'`, [org]);
  expect(projectZone(db, "p")).toEqual({
    zoneId: personal,
    assignmentGeneration: 3,
  });
});

test("a missing count is never recreated by a write to an existing project", () => {
  const { db, personal, work } = upgraded();
  withoutGuards(db, () => db.run(`DELETE FROM ${COUNTS}`));
  const before = everything(db);
  const refused = (sql: string, params: string[] = []) => {
    expect(() => db.run(sql, params)).toThrow(REFUSED);
    expect(everything(db)).toEqual(before);
  };
  for (const org of [personal, work]) {
    refused(`UPDATE ${ORG_PROJECTS} SET org_id=?`, [org]);
    for (const sql of [INSERT, REPLACE, OLD_WORKER_MOVE])
      refused(sql.replace("?, ?, ?", "?, ?, 2"), ["p", org]);
    expect(codeOf(() => bindOrgProject(db, org, "p", 2))).toBe("UNAVAILABLE");
  }
  refused(`DELETE FROM ${ORG_PROJECTS}`);
  db.run(INSERT, ["new", work, 2]);
  expect(projectZone(db, "new")).toEqual({
    zoneId: work,
    assignmentGeneration: 1,
  });
});

test("an unrelated table whose name starts like the count table is not damage", () => {
  const { db, personal } = directoryWith(emptyDatabase());
  db.run(`CREATE TABLE ${COUNTS}_archive (project TEXT)`);
  bindOrgProject(db, personal, "p", 1);
  expect(projectZone(db, "p")).toEqual({
    zoneId: personal,
    assignmentGeneration: 1,
  });
});

test("after a move a copied binding without the device key and an expired one never learn of the move", async () => {
  const { db, personal, work } = upgraded();
  const { issue, verify, spent } = await enrolledDevice(db);
  const first = await issue("first");
  const { signed } = first;
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      "Ed25519",
      (await keys()).privateKey,
      possessionBytes(signed.binding, "first"),
    ),
  );
  for (const org of [work, personal]) {
    bindOrgProject(db, org, "p", 2);
    expect(await verify({ signed })).toBe("BINDING_POSSESSION");
    expect(await verify({ signed, proof: { nonce: "first", signature } })).toBe(
      "BINDING_POSSESSION",
    );
    expect(await verify(first, projectZone(db, "p"), 200)).toBe(
      "BINDING_EXPIRED",
    );
    expect(await verify(first)).toBe("BINDING_ZONE");
  }
  expect(spent).toEqual([]);
});

test("the count table is not mistaken for data from the old store", () => {
  expect(hasV2Data(upgraded().db, undefined, undefined)).toBe(false);
});

test("an upgrade during an older serve writer's transaction is refused cleanly and counts that write after commit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "forge-zone-interleave-"));
  const file = join(dir, "serve.sqlite");
  let older:
    | Awaited<ReturnType<ReturnType<typeof createSqliteStore>["open"]>>
    | undefined;
  let newer:
    | Awaited<ReturnType<ReturnType<typeof createSqliteStore>["open"]>>
    | undefined;
  try {
    const store = createSqliteStore(dir);
    older = await store.open({ path: file, readOnly: false, busyTimeoutMs: 0 });
    if (!older.ok) throw new Error(older.unavailable.reason);
    const { personal, work } = directoryWith(older.handle.value);
    newer = await store.open({ path: file, readOnly: false, busyTimeoutMs: 0 });
    if (!newer.ok) throw new Error(newer.unavailable.reason);
    const olderDb = older.handle.value;
    const newerDb = newer.handle.value;
    olderDb.transaction(() => {
      olderDb.run(OLD_WORKER_MOVE, ["p", personal, 1]);
      expect(() => upgradeProjectZones(newerDb)).toThrow(/locked|busy/i);
    });
    expect(countParts(newerDb)).toEqual([]);
    expect(codeOf(() => projectZone(newerDb, "p"))).toBe("UNAVAILABLE");
    upgradeProjectZones(newerDb);
    expect(projectZone(newerDb, "p")).toEqual({
      zoneId: personal,
      assignmentGeneration: 1,
    });
    olderDb.run(OLD_WORKER_MOVE, ["p", work, 2]);
    olderDb.run(OLD_WORKER_MOVE, ["p", personal, 3]);
    expect(projectZone(newerDb, "p")).toEqual({
      zoneId: personal,
      assignmentGeneration: 3,
    });
  } finally {
    if (newer?.ok) await newer.handle.close();
    if (older?.ok) await older.handle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deleting a project row by explicit rowid while its count row is missing is refused", () => {
  const { db } = upgraded();
  const row = db.get(`SELECT rowid FROM ${ORG_PROJECTS} WHERE project='p'`);
  expect(row?.rowid).toBeDefined();
  withoutGuards(db, () => db.run(`DELETE FROM ${COUNTS}`));
  const before = everything(db);
  expect(() =>
    db.run(`DELETE FROM ${ORG_PROJECTS} WHERE rowid=?`, [Number(row!.rowid)]),
  ).toThrow(REFUSED);
  expect(everything(db)).toEqual(before);
});

test("standalone tracking starts with a new directory and survives reopen", () => {
  const db = emptyDatabase();
  directory.initializeServeDirectory(db, true);
  db.run(INSERT, ["p", "org", 1]);
  directory.initializeServeDirectory(db, true);
  expect(storedCount(db)?.generation).toBe(1);
});

test("standalone tracking refuses even an empty existing directory without changing rows or schema", () => {
  for (const populated of [false, true]) {
    const db = emptyDatabase();
    directory.initializeServeDirectory(db, false);
    if (populated) db.run(INSERT, ["p", "org", 1]);
    const snapshot = () => [
      db.all("SELECT * FROM sqlite_schema"),
      storedRow(db),
      db.get("SELECT total_changes() AS changes"),
    ];
    const before = snapshot();
    expect(() => directory.initializeServeDirectory(db, true)).toThrow(
      "generation tracking",
    );
    expect(snapshot()).toEqual(before);
  }
});
