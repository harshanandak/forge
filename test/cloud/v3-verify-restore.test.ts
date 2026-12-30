import { randomBytes, timingSafeEqual } from "node:crypto";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { Project } from "../../cloud/src/project.ts";
import { inheritRowStore, writableStore } from "../../cloud/src/store.ts";
import {
  appendStreams,
  initializeStreams,
  type StreamItem,
} from "../../cloud/src/stream-store.ts";
import { exportV3Stream } from "../../cloud/src/v3-export.ts";
import {
  encodePortable,
  objectKeyOf,
  readPortableObject,
  restoreV3Object,
} from "../../cloud/src/v3-restore.ts";
import {
  bindStorageRowCipher,
  sealBody,
  type RowCipher,
} from "../../cloud/src/v3-rows.ts";
import { verifyRestoreV3 } from "../../cloud/src/v3-verify-restore.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { exportV3 } from "./v3-export-helper.ts";
import type { Portable6 } from "../../cloud/src/v3-portable.ts";
import { isAdminRoute, routeOf } from "../../cloud/src/worker.ts";
import { ADMIN_ROUTES } from "../../src/serve/router.ts";
import { guardFixture, noWrites, probe } from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const timeout = 30_000;
const time = Date.parse("2026-12-15T03:00:00.000Z");
const env = { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" };
const identity = "7d2e4f60-1b3a-4c5d-8e9f-a0b1c2d3e4f5";
const actor = { kind: "agent", id: "fixture" };
const owner = {
  "X-Forge-Owner": "laptop",
  "X-Forge-Owner-Expires": String(time + 7_200_000),
};
const create = {
  op: "issue.create",
  requestId: "create",
  input: { title: "Before", body: "Details" },
  context: { actor },
};

beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

type Fixture = ReturnType<typeof guardFixture>;
type Json = Record<string, unknown>;

async function populated() {
  const f = guardFixture(env);
  expect((await f.send(probe, {})).status).toBe(200);
  expect((await f.send(`${probe}/command`, create, owner)).status).toBe(200);
  for (let i = 0; i < 8; i++) {
    const reply = await f.send(`${probe}/checkpoint`, {});
    expect(reply.status).toBe(200);
    if (!(reply.body as { value: { more: boolean } }).value.more) break;
  }
  return f;
}

async function restored() {
  const source = await populated();
  const { manifest, pin, pages } = exportV3(
    writableStore(source.storage),
    source.seal(),
    String(source.context.id),
    Project.admitLeaseRequest,
    undefined,
    undefined,
    undefined,
    identity,
  );
  source.db.close();
  const target = guardFixture(env);
  for (const [page, member] of pages.entries()) {
    const reply = await target.send(
      "restore",
      { page, ...member, ...(page === 0 ? { manifest } : {}) },
      page === 0 ? { "X-Forge-Manifest-Digest": pin } : {},
    );
    expect(reply.status).toBe(200);
  }
  return { target, manifest: manifest as Portable6, pin };
}

async function readback(f: Fixture) {
  const response = await f.fetch(
    new Request("https://fixture.example/p/a/restore/verify"),
  );
  return { status: response.status, body: (await response.json()) as Json };
}

test(
  "restore verify reads back the stopped restore's pages, pin and public digest without writes",
  async () => {
    const { target, manifest, pin } = await restored();
    using _target = target.db;
    const effects = target.observeEffects();
    const reply = await readback(target);
    expect(effects()).toEqual(noWrites);
    expect(reply.status).toBe(200);
    const value = (reply.body as { value: Json }).value;
    expect(value.envelopeDigest).toBe(pin);
    expect(value.envelopeDigest).toBe(manifest.envelopeDigest);
    expect(value.publicDigest).toBe(manifest.publicDigest);
    expect(value.coveredHead).toBe(manifest.head);
    expect(value.eventWatermark).toBe(manifest.eventWatermark);
    expect(value.pages).toEqual(manifest.pages);
    expect(typeof value.activationDigest).toBe("string");
  },
  timeout,
);

test(
  "restore verify hashes the stored page bodies rather than echoing the manifest",
  async () => {
    const { target, manifest } = await restored();
    using _target = target.db;
    const changed = manifest.pages.at(-1)!;
    target.db.run("UPDATE cloud_v3_pages SET body=body||' ' WHERE id=?", [
      changed.id,
    ]);
    const reply = await readback(target);
    expect(reply.status).toBe(200);
    const pages = (reply.body as { value: { pages: typeof manifest.pages } })
      .value.pages;
    const read = pages.find(({ id }) => id === changed.id)!;
    expect(read.bytes).toBe(changed.bytes + 1);
    expect(read.hash).not.toBe(changed.hash);
  },
  timeout,
);

test(
  "restore verify answers an empty cloud project without writes",
  async () => {
    const f = guardFixture(env);
    using _f = f.db;
    const effects = f.observeEffects();
    const reply = await readback(f);
    expect(effects()).toEqual(noWrites);
    expect(reply).toMatchObject({
      status: 200,
      body: { ok: true, value: { activated: false, pin: null } },
    });
  },
  timeout,
);

test(
  "restore verify refuses an ordinary project that is not an activated restore",
  async () => {
    const f = await populated();
    using _f = f.db;
    const effects = f.observeEffects();
    const reply = await readback(f);
    expect(effects()).toEqual(noWrites);
    expect(reply).toMatchObject({
      status: 409,
      body: {
        ok: false,
        error: {
          code: "INPUT_CONFLICT",
          message:
            "Restore verification reads only an activated restore before promotion",
        },
      },
    });
  },
  timeout,
);

test(
  "restore verify is an admin route on the Worker and on forge serve",
  () => {
    expect(routeOf("/p/a/restore/verify")).toBe("restore/verify");
    expect(isAdminRoute("restore/verify")).toBe(true);
    expect(ADMIN_ROUTES.has("restore/verify")).toBe(true);
  },
  timeout,
);

async function restoredWithStreams(items?: readonly StreamItem[]) {
  const source = await populated();
  const db = writableStore(source.storage);
  const seed: readonly StreamItem[] = items ?? [
    {
      scope: "project",
      block: "io.example/test",
      name: "keys",
      device: "dev-1",
      sequence: 1,
      author: "owner",
      body: JSON.stringify({ v: 1 }),
      kind: "record",
      key: "k1",
      base: 0,
    },
    {
      scope: "user",
      block: "io.example/test",
      name: "events",
      device: "dev-2",
      sequence: 1,
      author: "owner",
      body: JSON.stringify({ ok: true }),
      kind: "log",
    },
  ];
  for (let i = 0; i < seed.length; i += 64)
    appendStreams(db, { FORGE_HOME_STREAMS: "1" }, seed.slice(i, i + 64));
  const sourceEpoch = String(db.get("SELECT epoch FROM stream_home")?.epoch);
  const { manifest, pin, pages } = exportV3(
    db,
    source.seal(),
    String(source.context.id),
    Project.admitLeaseRequest,
    undefined,
    undefined,
    undefined,
    identity,
  );
  source.db.close();
  const target = guardFixture(env);
  for (const [page, member] of pages.entries()) {
    const reply = await target.send(
      "restore",
      { page, ...member, ...(page === 0 ? { manifest } : {}) },
      page === 0 ? { "X-Forge-Manifest-Digest": pin } : {},
    );
    expect(reply.status).toBe(200);
  }
  return { target, manifest: manifest as Portable6, pin, sourceEpoch };
}

function manyStreamItems(count = 100): StreamItem[] {
  const body = JSON.stringify("x".repeat(30_000));
  return Array.from({ length: count }, (_, i) => ({
    scope: "project" as const,
    block: "io.example/test",
    name: "bulk",
    device: "dev-bulk",
    sequence: i + 1,
    author: "owner",
    body,
    kind: "log" as const,
  }));
}

function newCipher(): RowCipher {
  return {
    project: "a",
    scope: "do-a",
    version: 1,
    key: randomBytes(32),
    kekId: "kek-test",
    cacheDeadline: undefined,
  };
}

test(
  "restore verify includes hashed stream pages from staged restore without writes",
  async () => {
    const { target, manifest, pin } = await restoredWithStreams();
    using _target = target.db;
    expect(manifest.pages.some(({ id }) => id.startsWith("stream:"))).toBe(
      true,
    );
    const effects = target.observeEffects();
    const reply = await readback(target);
    expect(effects()).toEqual(noWrites);
    expect(reply.status).toBe(200);
    const value = (reply.body as { value: Json }).value;
    expect(value.envelopeDigest).toBe(pin);
    expect(value.pages).toEqual(manifest.pages);

    const streamMember = manifest.pages.find(({ id }) => id === "stream:0")!;
    target.db.run("UPDATE cloud_v3_restore SET body=body||' ' WHERE id=?", [
      streamMember.id,
    ]);
    const tampered = await readback(target);
    expect(tampered.status).toBe(200);
    const pages = (tampered.body as { value: { pages: typeof manifest.pages } })
      .value.pages;
    const read = pages.find(({ id }) => id === streamMember.id)!;
    expect(read.bytes).toBe(streamMember.bytes + 1);
    expect(read.hash).not.toBe(streamMember.hash);
  },
  timeout,
);

test(
  "restore verify refuses a missing stream page in staged restore",
  async () => {
    const { target } = await restoredWithStreams();
    using _target = target.db;
    target.db.run("DELETE FROM cloud_v3_restore WHERE id='stream:0'");
    const reply = await readback(target);
    expect(reply.status).toBe(503);
  },
  timeout,
);

const liveDriftCases: readonly [
  string,
  (f: Fixture, sourceEpoch: string) => void,
][] = [
  [
    "live change row deleted",
    (f) => f.db.run("DELETE FROM stream_changes WHERE txSeq=1"),
  ],
  [
    "live change row changed",
    (f) =>
      f.db.run(
        "UPDATE stream_changes SET item=replace(item,'1','2') WHERE txSeq=1",
      ),
  ],
  [
    "live change row added",
    (f) =>
      f.db.run(
        'INSERT INTO stream_changes VALUES (99,\'["user","io.example/test","events"]\',\'{}\',0,0)',
      ),
  ],
  [
    "live head changed",
    (f) => f.db.run("UPDATE stream_heads SET revision=revision+1"),
  ],
  [
    "live request row changed",
    (f) => f.db.run("UPDATE stream_requests SET digest='tampered'"),
  ],
  [
    "live kind changed",
    (f) => f.db.run("UPDATE stream_kinds SET kind='log' WHERE kind='record'"),
  ],
  ["live stream_home dropped", (f) => f.db.exec("DROP TABLE stream_home")],
  [
    "live stream_home epoch reverted to source epoch",
    (f, sourceEpoch) =>
      f.db.run("UPDATE stream_home SET epoch=?", [sourceEpoch]),
  ],
];

for (const [label, mutate] of liveDriftCases) {
  test(
    `restore verify refuses ${label}`,
    async () => {
      const { target, sourceEpoch } = await restoredWithStreams();
      using _target = target.db;
      mutate(target, sourceEpoch);
      const reply = await readback(target);
      expect(reply).toMatchObject({
        status: 503,
        body: { ok: false, error: { code: "UNAVAILABLE" } },
      });
    },
    timeout,
  );
}

test(
  "restore verify refuses live stream tables when the export has no stream page",
  async () => {
    const { target } = await restored();
    using _target = target.db;
    initializeStreams(writableStore(target.storage));
    const reply = await readback(target);
    expect(reply).toMatchObject({
      status: 503,
      body: { ok: false, error: { code: "UNAVAILABLE" } },
    });
  },
  timeout,
);

test(
  "restore verify validates more than ten stream pages and detects drift on a later page",
  async () => {
    const { target, manifest, pin } = await restoredWithStreams(
      manyStreamItems(100),
    );
    using _target = target.db;
    const streamPages = manifest.pages.filter(({ id }) =>
      id.startsWith("stream:"),
    );
    expect(streamPages.length).toBeGreaterThan(10);
    const ok = await readback(target);
    expect(ok.status).toBe(200);
    const value = (ok.body as { value: Json }).value;
    expect(value.envelopeDigest).toBe(pin);
    expect(value.pages).toEqual(manifest.pages);

    target.db.run("DELETE FROM stream_changes WHERE txSeq=99");
    const drifted = await readback(target);
    expect(drifted).toMatchObject({
      status: 503,
      body: { ok: false, error: { code: "UNAVAILABLE" } },
    });
  },
  timeout,
);

test(
  "restore verify opens sealed stream pages and compares live rows",
  async () => {
    const cipher = newCipher();
    const { target, manifest } = await restoredWithStreams();
    using _target = target.db;
    const db = writableStore(target.storage);
    bindStorageRowCipher(target.storage, cipher);
    const plain = String(
      db.get("SELECT body FROM cloud_v3_restore WHERE id='stream:0'")?.body,
    );
    const sealed = sealBody(db, "page", "stream:0", plain);
    expect(sealed).toBeInstanceOf(Uint8Array);
    db.run("UPDATE cloud_v3_restore SET body=? WHERE id='stream:0'", [sealed]);
    const ok = verifyRestoreV3(db, target.seal());
    expect((ok as { pages: unknown }).pages).toEqual(manifest.pages);

    db.run("DELETE FROM stream_changes WHERE txSeq=1");
    expect(() => verifyRestoreV3(db, target.seal())).toThrow("UNAVAILABLE");
  },
  timeout,
);

test(
  "restore verify refuses a stored-object restore when live stream tables have no staged pages",
  async () => {
    const source = await populated();
    const sourceDb = writableStore(source.storage);
    appendStreams(sourceDb, { FORGE_HOME_STREAMS: "1" }, [
      {
        scope: "project",
        block: "io.example/test",
        name: "events",
        device: "dev-1",
        sequence: 1,
        author: "owner",
        body: JSON.stringify({ ok: true }),
        kind: "log",
      },
    ]);
    const hosted = exportV3Stream(
      sourceDb,
      source.seal(),
      String(source.context.id),
      Project.admitLeaseRequest,
      undefined,
      undefined,
      undefined,
      identity,
    );
    const bytes = encodePortable(hosted.manifest, hosted.pages, hosted.pin);
    source.db.close();

    const target = guardFixture(env);
    using _target = target.db;
    const seal = target.seal();
    const portable = readPortableObject(
      seal,
      objectKeyOf(seal, hosted.manifest.format, bytes),
      bytes,
    );
    const targetDb = writableStore(target.storage);
    restoreV3Object(targetDb, seal, portable, Project.admitLeaseRequest);
    let code: string | undefined;
    try {
      verifyRestoreV3(targetDb, seal, portable);
    } catch (error) {
      code = (error as { error?: { code?: string } }).error?.code;
    }
    expect(code).toBe("INPUT_CONFLICT");
  },
  timeout,
);

test(
  "restore verify reads and compares one staged stream body at a time",
  async () => {
    const { target, manifest } = await restoredWithStreams(
      manyStreamItems(100),
    );
    using _target = target.db;
    const expectedIds = manifest.pages
      .map(({ id }) => id)
      .filter((id) => id.startsWith("stream:"));
    expect(expectedIds.length).toBeGreaterThan(10);
    const base = writableStore(target.storage);
    const events: string[] = [];
    const bodyReads: string[] = [];
    const spy: SqlDatabase = {
      exec: (...args) => base.exec(...args),
      run: (...args) => base.run(...args),
      get(sql, params) {
        if (sql.includes("cloud_v3_restore") && /\bbody\b/.test(sql)) {
          const id = String(params?.[0] ?? "");
          bodyReads.push(id);
          events.push(`stage:${id}`);
        }
        return base.get(sql, params);
      },
      all(sql, params) {
        if (sql.includes("cloud_v3_restore") && /\bbody\b/.test(sql))
          throw new Error(`bulk stream body read: ${sql}`);
        if (sql.includes("FROM stream_changes")) events.push("live:changes");
        return base.all(sql, params);
      },
      transaction: (body) => base.transaction(body),
    };
    inheritRowStore(spy, base);
    verifyRestoreV3(spy, target.seal());
    expect(bodyReads).toEqual(expectedIds);
    const first = events.indexOf("stage:stream:0");
    const second = events.indexOf("stage:stream:1");
    const firstLive = events.indexOf("live:changes");
    expect(first).toBeGreaterThanOrEqual(0);
    expect(second).toBeGreaterThan(first);
    expect(firstLive).toBeGreaterThan(first);
    expect(firstLive).toBeLessThan(second);
  },
  timeout,
);
