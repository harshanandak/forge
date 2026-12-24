import { expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { storageOf } from "../../cloud/conformance/storage.ts";
import * as directory from "../../cloud/src/auth/directory.ts";
import { writableStore } from "../../cloud/src/store.ts";
import {
  issueBinding,
  possessionBytes,
  verifyBinding,
} from "../../cloud/src/v3-binding.ts";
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
const DAMAGED = [null, "x", 1.5, 0, -1, 2 ** 53];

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
    { signed, proof }: Awaited<ReturnType<typeof issue>>,
    zone = projectZone(db, "p"),
  ) => {
    const result = await verifyBinding(signed, {
      pins: new Map([["issuer", new Map([["k", issuer.publicKey]])]]),
      audience: {
        origin: "https://forge.example",
        project: "p",
        projectId: "pid",
        zoneId: zone.zoneId,
      },
      assignmentGeneration: zone.assignmentGeneration,
      nowSeconds: 100,
      enrolled: { deviceId: "d", deviceKeyId: "dk", key: device.publicKey },
      nonces: {
        consumeOnce: (nonce) => {
          if (spent.includes(nonce)) return Promise.resolve(false);
          spent.push(nonce);
          return Promise.resolve(true);
        },
      },
      proof,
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
  expect(await verify(before)).toBe("BINDING_AUDIENCE");
  expect(spent).toEqual([]);
  expect(await verify(await issue("after"))).toBe("accepted");
});

test("away and back refuses the first proof without spending its nonce, for personal and work organisations alike", async () => {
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
    expect(await verify(first)).toBe("BINDING_GENERATION");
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
  for (const value of [undefined, ...DAMAGED])
    expect(
      await verify(proof, {
        zoneId: personal,
        assignmentGeneration: value as number,
      }),
    ).toBe("BINDING_GENERATION");
  const zero = { zoneId: personal, assignmentGeneration: 0 };
  expect(await verify(await issue("zero", zero), zero)).toBe(
    "BINDING_GENERATION",
  );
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
  expect(await verify(first)).toBe("BINDING_GENERATION");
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
    const db = emptyDatabase();
    db.run(
      `CREATE TABLE ${ORG_PROJECTS} (project TEXT PRIMARY KEY, org_id TEXT NOT NULL, added_at INTEGER NOT NULL, generation INTEGER)`,
    );
    const { personal, work } = directoryWith(db);
    upgradeProjectZones(db);
    db.run(`INSERT INTO ${ORG_PROJECTS} VALUES ('p', ?, 1, ?)`, [
      personal,
      damaged,
    ]);
    const row = storedRow(db);
    expect(codeOf(() => projectZone(db, "p"))).toBe("UNAVAILABLE");
    for (const org of [personal, work])
      expect(codeOf(() => bindOrgProject(db, org, "p", 2))).toBe("UNAVAILABLE");
    expect(() => db.run(OLD_WORKER_MOVE, ["p", work, 2])).toThrow(
      "Zone generation is damaged",
    );
    expect(storedRow(db)).toEqual(row);
  }
});
