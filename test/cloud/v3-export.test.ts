import { timingSafeEqual } from "node:crypto";
import {
  afterEach,
  beforeEach,
  expect,
  mock,
  setSystemTime,
  test,
} from "bun:test";
import { restoreStreams, streamPages } from "../../cloud/src/stream-backup.ts";
import {
  appendStreams,
  BATCH_SIZE,
  readStreams,
  STREAM_LIMITS,
} from "../../cloud/src/stream-store.ts";
import { checkStoredFormat } from "../../cloud/src/format-guard.ts";
import { Project } from "../../cloud/src/project.ts";
import {
  encodePortable,
  objectKeyOf,
  readPortableObject,
  restoreV3Object,
} from "../../cloud/src/v3-restore.ts";
import { exportV3Stream } from "../../cloud/src/v3-export.ts";
import {
  EXPORT_JSON_CONTENT_TYPE,
  createExportJsonStream,
} from "../../cloud/src/v3-export-stream.ts";
import { storageOf } from "../../cloud/conformance/storage.ts";
import { createWorker } from "../../cloud/src/worker.ts";
import { readV3Value } from "../../cloud/src/v3-store.ts";
import {
  authenticateManifest,
  type Manifest,
  sealOf,
  signManifest,
  verifyManifest,
} from "../../cloud/src/v3-seal.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { canonicalJson, digestBytes } from "../../src/core/config/pointer.ts";
import {
  guardFixture,
  newKey,
  noWrites,
  portableOf,
  portableUpload,
  probe,
  recovered,
} from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const timeout = 30_000;
const time = Date.parse("2026-11-20T12:00:00.000Z");
const env = { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" };
const actor = { kind: "agent", id: "fixture" };
const session = { id: "fixture" };
const holder = { actor, session };
const ownerHeaders = {
  "X-Forge-Owner": "laptop",
  "X-Forge-Owner-Expires": String(time + 7_200_000),
};
const create = {
  op: "issue.create",
  requestId: "create",
  input: { title: "Before", body: "Details" },
  context: { actor },
};
const claim = {
  op: "issue.claim",
  requestId: "claim",
  input: { id: "forge-1", ttlSeconds: 60 },
  context: holder,
};
const update = {
  op: "issue.update",
  requestId: "update",
  input: { id: "forge-1", expectRevision: 1, title: "After" },
  context: { ...holder, leaseGeneration: 1 },
};
const show = {
  op: "issue.show",
  requestId: "show",
  input: { id: "forge-1" },
  context: { actor },
};
const list = {
  op: "issue.list",
  requestId: "list",
  input: {},
  context: { actor },
};

beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

type Fixture = ReturnType<typeof guardFixture>;
type Json = Record<string, unknown>;
type Reply = { status: number; body: Json };
type Exported = {
  manifest: Manifest;
  pin: string;
  pages: { id: string; body: string }[];
};

const exportRequest = (body?: unknown, headers: Record<string, string> = {}) =>
  new Request("https://fixture.example/p/a/export", {
    method: "POST",
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const post = async (
  f: Fixture,
  body?: unknown,
  headers?: Record<string, string>,
): Promise<Reply> => {
  const response = await f.fetch(exportRequest(body, headers));
  return { status: response.status, body: (await response.json()) as Json };
};
const typed = (f: Fixture, call: object) =>
  f.send(`${probe}/command`, call, ownerHeaders);
const rows = (f: Fixture) =>
  f.db
    .query<{ sequence: number }, []>(
      "SELECT sequence FROM cloud_v3_commits ORDER BY sequence",
    )
    .all();

async function provision(f: Fixture) {
  expect((await f.send(probe, {})).status).toBe(200);
}

async function checkpoint(f: Fixture) {
  for (let i = 0; i < 8; i++) {
    const reply = await f.send(`${probe}/checkpoint`, {});
    expect(reply.status).toBe(200);
    const value = (reply.body as { value: { more: boolean } }).value;
    if (!value.more) break;
  }
  expect(rows(f)).toEqual([]);
}

async function exportBackup(f: Fixture): Promise<Exported> {
  const effects = f.observeEffects();
  const reply = await post(f);
  expect(reply.status).toBe(200);
  expect(reply.body).toMatchObject({ ok: true });
  expect(effects()).toEqual(noWrites);
  return (reply.body as unknown as { value: Exported }).value;
}

async function populated() {
  const f = guardFixture(env);
  await provision(f);
  for (const call of [create, claim, update])
    expect((await typed(f, call)).status).toBe(200);
  await checkpoint(f);
  return f;
}

async function restoredTarget(source: Fixture, exported: Exported) {
  const target = guardFixture(env, {
    key: source.env.V3_SEAL_KEY as string,
  });
  for (const page of exported.pages.keys()) {
    const member = exported.pages[page]!;
    const reply = await target.send(
      "restore",
      {
        page,
        ...member,
        ...(page === 0 ? { manifest: exported.manifest } : {}),
      },
      page === 0 ? { "X-Forge-Manifest-Digest": exported.pin } : {},
    );
    expect(reply).toMatchObject({
      status: 200,
      body: {
        ok: true,
        value: { page, verified: page === exported.pages.length - 1 },
      },
    });
  }
  return target;
}

test(
  "v3 export round-trips through restore with matching show list and lease holder",
  async () => {
    const source = await populated();
    using _source = source.db;
    const exported = await exportBackup(source);
    expect(exported.manifest.source).toBe(String(source.context.id));
    const target = await restoredTarget(source, exported);
    using _target = target.db;
    setSystemTime(time + 120_000);
    expect(await typed(target, show)).toEqual(await typed(source, show));
    expect(await typed(target, list)).toEqual(await typed(source, list));
    const leaseOf = (f: Fixture) => {
      const db = writableStore(f.storage);
      const image = recovered(db, f.seal());
      return readV3Value(db, image, "lease", "issue:work-1") as {
        holder: unknown;
        releasedAt?: string;
      };
    };
    const before = leaseOf(source);
    const after = leaseOf(target);
    expect(after.holder).toEqual(before.holder);
    expect(after.releasedAt).toBeDefined();
  },
  timeout,
);

test(
  "v3 export pin and mac verify under the production seal and fail under another key",
  async () => {
    const source = await populated();
    using _source = source.db;
    const exported = await exportBackup(source);
    const { manifest, pin } = exported;
    expect(pin).toBe(digestBytes(canonicalJson(manifest)));
    expect(verifyManifest(source.seal(), manifest)).toBe(true);
    expect(authenticateManifest(source.seal(), manifest, pin)).toBeDefined();
    const other = sealOf(
      { V3_SEAL_KEY: newKey() },
      { toString: () => "another-project" },
    );
    expect(verifyManifest(other, manifest)).toBe(false);
    expect(authenticateManifest(other, manifest, pin)).toBeUndefined();
  },
  timeout,
);

async function activatedFixture() {
  const source = guardFixture(env);
  await provision(source);
  await checkpoint(source);
  const target = guardFixture(env);
  const upload = portableUpload(target, portableOf(source));
  for (const page of [0, 1, 2]) expect((await upload(page)).status).toBe(200);
  source.db.close();
  return target;
}

async function refusalFixture(kind: string) {
  if (kind === "generation 0") {
    const f = guardFixture(env);
    await provision(f);
    return f;
  }
  if (kind === "a non-empty tail") {
    const f = await populated();
    expect(
      (
        await typed(f, {
          ...create,
          requestId: "tail-create",
          input: { title: "Tail" },
        })
      ).status,
    ).toBe(200);
    return f;
  }
  if (kind === "a staged restore") {
    const f = await populated();
    f.db.exec(
      "CREATE TABLE cloud_v3_restore (id TEXT PRIMARY KEY, body TEXT NOT NULL, request TEXT NOT NULL, manifest TEXT, pin TEXT, verified INTEGER NOT NULL) WITHOUT ROWID",
    );
    return f;
  }
  return activatedFixture();
}

test.each([
  ["generation 0", "the checkpoint roster is not portable"],
  ["a non-empty tail", "commits follow the covered head"],
  ["a staged restore", "an admin restore is under way"],
  ["an activated restore", "the root is an activated restore"],
] as const)(
  "v3 export refuses %s with no signature and no writes",
  async (kind, reason) => {
    const f = await refusalFixture(kind);
    using _db = f.db;
    const effects = f.observeEffects();
    const reply = await post(f);
    expect(reply.status).toBe(409);
    expect(reply.body).not.toHaveProperty("value");
    expect(reply.body.error).toMatchObject({
      code: "INPUT_CONFLICT",
      retry: "reconcile_first",
    });
    expect((reply.body.error as { message: string }).message).toContain(reason);
    expect(effects()).toEqual(noWrites);
  },
  timeout,
);

test(
  "v3 export refuses a tampered page row without returning a manifest",
  async () => {
    const f = await populated();
    using _db = f.db;
    f.db.run(
      "UPDATE cloud_v3_pages SET body=body||' ' WHERE id='transcript:0'",
    );
    const effects = f.observeEffects();
    const reply = await post(f);
    expect(reply.status).toBe(503);
    expect(reply.body).toMatchObject({
      ok: false,
      error: { code: "UNAVAILABLE" },
    });
    expect(reply.body).not.toHaveProperty("value");
    expect(JSON.stringify(reply.body)).not.toContain("forge-cloud-portable/4");
    expect(effects()).toEqual(noWrites);
  },
  timeout,
);

test(
  "v3 export carries no device token id hash mac or secret",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    await provision(f);
    const issuedReply = await f.send("devices", {
      device: "laptop",
      session: "fixture",
      ttlMs: 3_600_000,
    });
    expect(issuedReply.status).toBe(200);
    const issued = (
      issuedReply.body as { value: { id: string; token: string } }
    ).value;
    const row = () =>
      f.db
        .query<{ hash: string; mac: string }, [string]>(
          "SELECT hash, mac FROM cloud_v3_tokens WHERE id=?",
        )
        .get(issued.id)!;
    const before = row();
    expect((await f.send("revoke", { id: issued.id })).status).toBe(200);
    const after = row();
    expect(after.hash).toBe(before.hash);
    expect(after.mac).not.toBe(before.mac);
    await checkpoint(f);
    const exported = await exportBackup(f);
    const artifact =
      canonicalJson(exported.manifest) +
      exported.pages.map(({ body }) => body).join("");
    for (const material of [
      issued.id,
      before.hash,
      before.mac,
      after.mac,
      issued.token,
      issued.token.split(".")[1]!,
    ])
      expect(artifact).not.toContain(material);
  },
  timeout,
);

test(
  "the worker requires an admin token for v3 export and a nonempty body is refused",
  async () => {
    const target = await populated();
    using _target = target.db;
    const fetch = mock(target.fetch);
    const bindings = {
      ADMIN_TOKEN: "fixture-admin",
      PROJECTS: { idFromName: (name: string) => name, get: () => ({ fetch }) },
    };
    const worker = createWorker();
    const staged = target.snapshot();
    const effects = target.observeEffects();
    for (const [headers, code] of [
      [{}, "AUTH_REQUIRED"],
      [{ authorization: "Bearer fixture-device" }, "AUTH_INVALID"],
    ] as const) {
      const response = await worker.fetch(
        exportRequest(undefined, headers),
        bindings,
      );
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({
        ok: false,
        error: { code },
      });
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(target.snapshot()).toEqual(staged);
    const admin = { authorization: "Bearer fixture-admin" };
    const withBody = await worker.fetch(exportRequest({}, admin), bindings);
    expect(withBody.status).toBe(400);
    expect(await withBody.json()).toMatchObject({
      ok: false,
      error: { code: "INPUT_INVALID" },
    });
    const empty = await worker.fetch(exportRequest(undefined, admin), bindings);
    expect(empty.status).toBe(200);
    expect(await empty.json()).toMatchObject({ ok: true });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(effects()).toEqual(noWrites);
  },
  timeout,
);

const streamsOn = { FORGE_HOME_STREAMS: "1" };
const entry = {
  scope: "project",
  block: "io.example/test",
  name: "keys",
  device: "phone",
  sequence: 1,
  author: "owner",
  body: "null",
  kind: "record",
  key: "key",
  base: 0,
} as const;
test(
  "checkpoint reload preserves positions and portable restore restarts lost futures while replaying original receipts",
  async () => {
    const source = guardFixture(env);
    using _source = source.db;
    await provision(source);
    const db = writableStore(source.storage);
    const answer = appendStreams(db, streamsOn, [
      entry,
      { ...entry, base: 1, sequence: 2, deleted: true },
    ]);
    const logs = Array.from({ length: 12 }, (_, i) => ({
      scope: "user" as const,
      block: entry.block,
      name: "events",
      device: entry.device,
      author: entry.author,
      kind: "log" as const,
      sequence: i + 3,
      body: JSON.stringify("x".repeat(30000)),
    }));
    const logBytes = logs.reduce(
      (sum, item) => sum + Buffer.byteLength(JSON.stringify(item)),
      0,
    );
    appendStreams(db, streamsOn, logs, {
      ...STREAM_LIMITS,
      changeBytes: logBytes,
    });
    expect((await typed(source, create)).status).toBe(200);
    const home = db.get("SELECT * FROM stream_home");
    const totalBytes = db
      .all("SELECT item FROM stream_changes")
      .reduce((sum, r) => sum + Buffer.byteLength(String(r.item)), 0);
    expect(home?.owner).toBe(entry.author);
    expect(home?.bytes).toBe(totalBytes);
    await checkpoint(source);
    expect(
      writableStore(source.storage).get("SELECT * FROM stream_home"),
    ).toEqual(home);
    const backup = await exportBackup(source);
    expect(
      backup.pages.filter((p) => p.id.startsWith("stream:")).length,
    ).toBeGreaterThan(1);
    const hosted = exportV3Stream(
      db,
      source.seal(),
      String(source.context.id),
      Project.admitLeaseRequest,
      undefined,
      undefined,
      undefined,
      "12345678-1234-4123-8123-123456789abc",
    );
    const bytes = encodePortable(hosted.manifest, hosted.pages, hosted.pin);
    const future = appendStreams(db, streamsOn, [
      { ...entry, key: "later", sequence: 15 },
    ])[0]!;
    const target = await restoredTarget(source, backup);
    using _target = target.db;
    const last = backup.pages.length - 1;
    const beforeRetry = writableStore(target.storage).get(
      "SELECT * FROM stream_home",
    );
    expect(
      (await target.send("restore", { page: last, ...backup.pages[last] }))
        .status,
    ).toBe(200);
    expect(
      writableStore(target.storage).get("SELECT * FROM stream_home"),
    ).toEqual(beforeRetry);

    const object = guardFixture(env, { key: source.env.V3_SEAL_KEY as string });
    using _object = object.db;
    const seal = object.seal();
    const portable = readPortableObject(
      seal,
      objectKeyOf(seal, hosted.manifest.format, bytes),
      bytes,
    );
    const interrupted = storageOf(object.db, undefined, (statement) => {
      if (statement.startsWith("INSERT INTO stream_requests"))
        throw new Error("interrupted receipt");
    });
    expect(() =>
      restoreV3Object(
        writableStore(interrupted.storage),
        seal,
        portable,
        Project.admitLeaseRequest,
      ),
    ).toThrow("interrupted receipt");
    expect(
      object.db
        .query(
          "SELECT name FROM sqlite_schema WHERE name LIKE 'stream_%' OR name='cloud_v3_root'",
        )
        .all(),
    ).toEqual([]);
    const restore = () =>
      restoreV3Object(
        writableStore(object.storage),
        seal,
        portable,
        Project.admitLeaseRequest,
      );
    restore();
    const initial = writableStore(object.storage).get(
      "SELECT * FROM stream_home",
    );
    restore();
    expect(
      writableStore(object.storage).get("SELECT * FROM stream_home"),
    ).toEqual(initial);
    for (const f of [target, object]) {
      const restored = writableStore(f.storage);
      expect(checkStoredFormat(f.storage, 4).ok).toBe(false);
      expect(checkStoredFormat(f.storage)).toEqual({
        ok: true,
        requiredVersion: 5,
      });
      expect(restored.get("SELECT * FROM stream_home")).toEqual({
        ...home,
        epoch: String(restored.get("SELECT epoch FROM stream_home")?.epoch),
      });
      expect(restored.get("SELECT owner, bytes FROM stream_home")).toEqual({
        owner: entry.author,
        bytes: totalBytes,
      });
      expect(restored.get("SELECT epoch FROM stream_home")?.epoch).not.toBe(
        home?.epoch,
      );
      expect(readStreams(restored, future).restart).toBe(true);
      expect(appendStreams(restored, streamsOn, [entry])).toEqual(
        answer.slice(0, 1),
      );
      for (const table of [
        "stream_changes",
        "stream_heads",
        "stream_kinds",
        "stream_requests",
      ]) {
        const columns =
          table === "stream_requests"
            ? "device,sequence,digest,txSeq,revision"
            : "*";
        const query =
          "SELECT " +
          columns +
          " FROM " +
          table +
          (table === "stream_kinds" ? "" : " WHERE txSeq<=14") +
          " ORDER BY rowid";
        expect(restored.all(query)).toEqual(db.all(query));
      }
    }
  },
  timeout,
);

test(
  "cut stream page cannot publish any history and a concurrent append invalidates the export",
  async () => {
    const source = await populated();
    using _source = source.db;
    const db = writableStore(source.storage);
    const original = await exportBackup(source);
    expect(await exportBackup(source)).toEqual(original);
    appendStreams(db, streamsOn, [entry]);
    const backup = await exportBackup(source);
    const target = guardFixture(env, { key: source.env.V3_SEAL_KEY as string });
    using _target = target.db;
    for (const [page, member] of backup.pages.entries()) {
      const cut = member.id.startsWith("stream:");
      const reply = await target.send(
        "restore",
        {
          page,
          ...member,
          ...(cut ? { body: member.body.slice(1) } : {}),
          ...(page === 0 ? { manifest: backup.manifest } : {}),
        },
        page === 0 ? { "X-Forge-Manifest-Digest": backup.pin } : {},
      );
      if (cut) expect(JSON.stringify(reply.body)).toContain("damaged stream");
      else expect(reply.status).toBe(200);
    }
    expect(
      target.db
        .query(
          "SELECT name FROM sqlite_schema WHERE name IN ('stream_home','cloud_v3_root','cloud_v3_restore')",
        )
        .all(),
    ).toEqual([]);
    const stream = exportV3Stream(
      db,
      source.seal(),
      "a",
      Project.admitLeaseRequest,
    );
    appendStreams(db, streamsOn, [{ ...entry, key: "other", sequence: 2 }]);
    expect(() => [...stream.pages]).toThrow("streams changed");
  },
  timeout,
);

test(
  "restoreStreams refuses bad stream_home owner or bytes and restored epoch column keeps 1024 requests",
  () => {
    const f = guardFixture(env);
    using _f = f.db;
    const db = writableStore(f.storage);
    for (const values of [
      ["e", 0, 0],
      ["e", 0, 0, 123, 0],
      ["e", 0, 0, "owner", -1],
      ["e", 0, 0, "owner", 1.5],
    ]) {
      const body = JSON.stringify([[0, ...values]]);
      expect(() =>
        restoreStreams(
          db,
          [{ id: "stream:0", hash: digestBytes(body), bytes: body.length }],
          () => body,
        ),
      ).toThrow("damaged stream");
    }
    const good = JSON.stringify([
      [0, "old-epoch", 0, 0, null, 0],
      [5, 1, 0, 0, 0, 0],
    ]);
    restoreStreams(
      db,
      [{ id: "stream:0", hash: digestBytes(good), bytes: good.length }],
      () => good,
    );
    for (let start = 1; start <= 1100; start += BATCH_SIZE) {
      const batch = [];
      for (let s = start; s < start + BATCH_SIZE && s <= 1100; s++)
        batch.push({
          ...entry,
          sequence: s,
          base: s - 1,
          body: JSON.stringify(s),
        });
      appendStreams(db, streamsOn, batch);
    }
    expect(
      db.all("SELECT sequence FROM stream_requests WHERE device=?", [
        entry.device,
      ]),
    ).toHaveLength(1024);
  },
  timeout,
);

const packStreams = (bodies: string[]) => ({
  members: bodies.map((body, i) => ({
    id: `stream:${i}`,
    hash: digestBytes(body),
    bytes: Buffer.byteLength(body),
  })),
  read: (id: string) => bodies[Number(id.slice("stream:".length))],
});

test(
  "restoreStreams refuses incomplete, reordered, mistyped, and conflicting stream pages",
  () => {
    const source = guardFixture(env);
    using _source = source.db;
    const sourceDb = writableStore(source.storage);
    appendStreams(sourceDb, streamsOn, [
      entry,
      ...Array.from({ length: 12 }, (_, i) => ({
        scope: "user" as const,
        block: entry.block,
        name: "events",
        device: entry.device,
        author: entry.author,
        kind: "log" as const,
        sequence: i + 2,
        body: JSON.stringify("x".repeat(30000)),
      })),
    ]);
    const pages = [...streamPages(sourceDb)].map((p) => p.body);
    expect(pages.length).toBeGreaterThan(1);

    const home = [0, "e", 2, 1, null, 0];
    const kind = [1, '["project","io.example/test","keys"]', "record"];
    const badCases: [string, string[]][] = [
      ["dropped last page", pages.slice(0, -1)],
      ["swapped pages", [pages[1]!, pages[0]!, ...pages.slice(2)]],
      ["missing end row", [JSON.stringify([home])]],
      [
        "extra row after end row",
        [JSON.stringify([home, [5, 1, 0, 0, 0, 0], kind])],
      ],
      [
        "extra page after end row",
        [JSON.stringify([home, [5, 1, 0, 0, 0, 0]]), JSON.stringify([kind])],
      ],
      ["count mismatch", [JSON.stringify([home, [5, 1, 1, 0, 0, 0]])]],
      ["home row twice", [JSON.stringify([home, home, [5, 2, 0, 0, 0, 0]])]],
      [
        "non-home row first",
        [JSON.stringify([kind, home, [5, 1, 1, 0, 0, 0]])],
      ],
      [
        "wrong table order",
        [
          JSON.stringify([
            home,
            [2, 1, "s", "{}", 0, 0],
            kind,
            [5, 1, 1, 1, 0, 0],
          ]),
        ],
      ],
      [
        "wrong value count",
        [JSON.stringify([home, [1, "s"], [5, 1, 1, 0, 0, 0]])],
      ],
      [
        "extra value on non-request table",
        [JSON.stringify([home, [1, "s", "log", "extra"], [5, 1, 1, 0, 0, 0]])],
      ],
      [
        "bad request epoch type",
        [
          JSON.stringify([
            home,
            [4, "d", 1, "h", 1, 0, 123],
            [5, 1, 0, 0, 0, 1],
          ]),
        ],
      ],
      [
        "bad floor above txSeq",
        [
          JSON.stringify([
            [0, "e", 1, 2, null, 0],
            [5, 1, 0, 0, 0, 0],
          ]),
        ],
      ],
      [
        "bad floor negative",
        [
          JSON.stringify([
            [0, "e", 1, -1, null, 0],
            [5, 1, 0, 0, 0, 0],
          ]),
        ],
      ],
      [
        "bad floor fraction",
        [
          JSON.stringify([
            [0, "e", 1, 0.5, null, 0],
            [5, 1, 0, 0, 0, 0],
          ]),
        ],
      ],
      [
        "bad txSeq negative",
        [
          JSON.stringify([
            [0, "e", -1, 0, null, 0],
            [5, 1, 0, 0, 0, 0],
          ]),
        ],
      ],
      [
        "bad txSeq fraction",
        [
          JSON.stringify([
            [0, "e", 1.5, 0, null, 0],
            [5, 1, 0, 0, 0, 0],
          ]),
        ],
      ],
      [
        "duplicate primary key",
        [JSON.stringify([home, kind, kind, [5, 1, 2, 0, 0, 0]])],
      ],
    ];
    const failed: string[] = [];
    for (const [label, bodies] of badCases) {
      const f = guardFixture(env);
      using _f = f.db;
      const db = writableStore(f.storage);
      const { members, read } = packStreams(bodies);
      try {
        restoreStreams(db, members, read);
        failed.push(`${label}: did not throw`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!message.includes("Missing or damaged stream backup page"))
          failed.push(`${label}: ${message}`);
      }
    }
    expect(failed).toEqual([]);
  },
  timeout,
);

test(
  "JSON export matches collected bytes for multi-page streams and refuses a midway stream append",
  async () => {
    const source = await populated();
    using _source = source.db;
    const db = writableStore(source.storage);
    appendStreams(db, streamsOn, [
      entry,
      ...Array.from({ length: 12 }, (_, i) => ({
        scope: "user" as const,
        block: entry.block,
        name: "events",
        device: entry.device,
        author: entry.author,
        kind: "log" as const,
        sequence: i + 2,
        body: JSON.stringify("x".repeat(30000)),
      })),
    ]);
    const collected = exportV3Stream(
      db,
      source.seal(),
      String(source.context.id),
      Project.admitLeaseRequest,
    );
    const expected = JSON.stringify({
      ok: true,
      value: {
        manifest: collected.manifest,
        pin: collected.pin,
        pages: [...collected.pages],
      },
    });
    const response = await source.fetch(exportRequest());
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(EXPORT_JSON_CONTENT_TYPE);
    expect(await response.text()).toBe(expected);

    const reader = createExportJsonStream(
      db,
      source.seal(),
      String(source.context.id),
      Project.admitLeaseRequest,
    ).getReader();
    const decoder = new TextDecoder();
    const parts: string[] = [];
    const seen: { id: string; body: string }[] = [];
    let appended = false;
    let error: unknown;
    for (;;) {
      try {
        const chunk = await reader.read();
        if (chunk.done) break;
        const text = decoder.decode(chunk.value);
        parts.push(text);
        if (text.startsWith(',{"id":"stream:0"')) {
          appendStreams(db, streamsOn, [
            { ...entry, key: "midway", sequence: 99 },
          ]);
          appended = true;
        }
        if (text.startsWith('{"id":') || text.startsWith(',{"id":'))
          seen.push(
            JSON.parse(text.startsWith(",") ? text.slice(1) : text) as {
              id: string;
              body: string;
            },
          );
      } catch (caught) {
        error = caught;
        break;
      }
    }
    expect(appended).toBe(true);
    expect(error instanceof Error ? error.message : String(error)).toContain(
      "streams changed",
    );
    const cut = parts.join("");
    expect(() => {
      JSON.parse(cut);
    }).toThrow();
    const target = guardFixture(env);
    using _target = target.db;
    const partialStreams = seen.filter((p) => p.id.startsWith("stream:"));
    expect(partialStreams.length).toBeGreaterThan(0);
    expect(partialStreams.length).toBeLessThan(
      collected.manifest.pages.filter((p) => p.id.startsWith("stream:")).length,
    );
    const byId = new Map(partialStreams.map((p) => [p.id, p.body]));
    expect(() =>
      restoreStreams(
        writableStore(target.storage),
        partialStreams.map((p) => ({
          id: p.id,
          hash: digestBytes(p.body),
          bytes: Buffer.byteLength(p.body),
        })),
        (id) => byId.get(id),
      ),
    ).toThrow("Missing or damaged stream backup page");
  },
  timeout,
);

test(
  "page-by-page restore clears staged state after a digest-valid bad stream page so a good restore succeeds",
  async () => {
    const source = await populated();
    using _source = source.db;
    const db = writableStore(source.storage);
    appendStreams(db, streamsOn, [entry]);
    const good = await exportBackup(source);
    const badBody = JSON.stringify([[0, "e", 1, 2, null, 0]]);
    const { mac: _mac, ...unsigned } = good.manifest;
    const badPagesMeta = good.manifest.pages.map((m) =>
      m.id === "stream:0"
        ? {
            ...m,
            bytes: Buffer.byteLength(badBody),
            hash: digestBytes(badBody),
          }
        : m,
    );
    const badManifest = signManifest(source.seal(), {
      ...unsigned,
      pages: badPagesMeta,
    });
    const badPin = digestBytes(canonicalJson(badManifest));
    const badPages = good.pages.map((p) =>
      p.id === "stream:0" ? { id: p.id, body: badBody } : p,
    );

    const target = guardFixture(env, { key: source.env.V3_SEAL_KEY as string });
    using _target = target.db;
    for (const [page, member] of badPages.entries()) {
      const reply = await target.send(
        "restore",
        {
          page,
          ...member,
          ...(page === 0 ? { manifest: badManifest } : {}),
        },
        page === 0 ? { "X-Forge-Manifest-Digest": badPin } : {},
      );
      if (page === badPages.length - 1) {
        expect(reply.body).toMatchObject({
          ok: false,
          error: { code: "RESTORE_INVALID_ROW" },
        });
      } else {
        expect(reply.status).toBe(200);
      }
    }
    expect(
      target.db
        .query(
          "SELECT name FROM sqlite_schema WHERE name IN ('stream_home','cloud_v3_root','cloud_v3_restore')",
        )
        .all(),
    ).toEqual([]);

    for (const [page, member] of good.pages.entries()) {
      const reply = await target.send(
        "restore",
        {
          page,
          ...member,
          ...(page === 0 ? { manifest: good.manifest } : {}),
        },
        page === 0 ? { "X-Forge-Manifest-Digest": good.pin } : {},
      );
      expect(reply).toMatchObject({
        status: 200,
        body: {
          ok: true,
          value: { page, verified: page === good.pages.length - 1 },
        },
      });
    }
  },
  timeout,
);
