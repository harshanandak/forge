import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { canonicalJson, digestBytes } from "../../src/core/config/pointer.ts";
import {
  appendV3Frames,
  BUCKET_FILL_BYTES,
  bucketFillBytesFrom,
  bucketOf,
  PAGE_BYTES,
  publishV3,
  readV3Value,
  type V3Image,
} from "../../cloud/src/v3-store.ts";
import { writableStore } from "../../cloud/src/store.ts";
import {
  guardFixture,
  probe,
  recovered,
  trustedManifest,
} from "./v3-project.fixture.ts";

const timeout = 30_000;
const time = Date.parse("2026-11-20T12:00:00.000Z");
const env = { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" };
const smallFill = {
  ...env,
  FORGE_CLOUD_V3_BUCKET_FILL_BYTES: "1024",
};

beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

type Fixture = ReturnType<typeof guardFixture>;
type Page = { id: string; body: string };
type Member = { id: string; bytes: number; hash: string };
type Exported = {
  manifest: {
    format: string;
    head: number;
    eventWatermark: number;
    recordFloor: number;
    publicDigest: string;
    pages: readonly Member[];
    source: string;
    mac: string;
  };
  pin: string;
  pages: Page[];
};

const rows = (f: Fixture) =>
  f.db
    .query<{ sequence: number; body: string }, []>(
      "SELECT sequence, body FROM cloud_v3_commits ORDER BY sequence",
    )
    .all();
const pages = (f: Fixture) =>
  f.db.query<Page, []>("SELECT id, body FROM cloud_v3_pages ORDER BY id").all();
const bucketPages = (f: Fixture, kind: string) =>
  pages(f)
    .filter(({ id }) => id.startsWith(`${kind}:`))
    .sort((a, b) => Number(a.id.split(":")[1]) - Number(b.id.split(":")[1]));

const putRecords = (
  first: number,
  count: number,
  padding: number,
  revision = 1,
) => {
  const records = Array.from({ length: count }, (_value, index) => ({
    key: `r${first + index}`,
    revision,
    value: { pad: "x".repeat(padding) },
  }));
  return {
    operation: "fixture.put",
    time: Date.now(),
    events: records,
    changes: records.map(({ key, revision: rev, value }) => ({
      key,
      value: { revision: rev, value },
    })),
  };
};

const appendPortable = (f: Fixture, image: V3Image, frame: unknown) => {
  const result = appendV3Frames(
    writableStore(f.storage),
    f.seal(),
    [frame],
    () => image,
  );
  publishV3(image);
  return result;
};

async function provision(f: Fixture) {
  expect((await f.send(probe, {})).status).toBe(200);
}

async function checkpoint(f: Fixture) {
  const reply = await f.send(`${probe}/checkpoint`, {});
  expect(reply.status).toBe(200);
  return reply.body as { value: { more: boolean } };
}

async function drain(f: Fixture) {
  for (let i = 0; i < 24; i++) {
    if (!(await checkpoint(f)).value.more) break;
  }
  expect(rows(f)).toEqual([]);
}

async function rebalance(f: Fixture) {
  let count = 0;
  for (let i = 0; i < 8; i++) {
    await drain(f);
    const next = bucketPages(f, "directory").length;
    if (next === count) return next;
    count = next;
  }
  throw new Error("bucket rebalancing did not converge");
}

async function exportBackup(f: Fixture): Promise<Exported> {
  const response = await f.fetch(
    new Request("https://fixture.example/p/a/export", { method: "POST" }),
  );
  expect(response.status).toBe(200);
  const body = (await response.json()) as { ok: boolean; value: Exported };
  expect(body.ok).toBe(true);
  expect(body.value.manifest.format).toBe("forge-cloud-portable/5");
  expect(body.value.pin).toBe(digestBytes(canonicalJson(body.value.manifest)));
  return body.value;
}

async function uploadOne(
  target: Fixture,
  exported: Pick<Exported, "manifest" | "pin">,
  page: number,
  member: Page,
) {
  return await target.send(
    "restore",
    {
      page,
      id: member.id,
      body: member.body,
      ...(page === 0 ? { manifest: exported.manifest } : {}),
    },
    page === 0 ? { "X-Forge-Manifest-Digest": exported.pin } : {},
  );
}

async function upload(
  target: Fixture,
  exported: Pick<Exported, "manifest" | "pin">,
  uploaded: readonly Page[],
) {
  const replies = [];
  for (const [page, member] of uploaded.entries())
    replies.push(await uploadOne(target, exported, page, member));
  return replies;
}

async function bucketedSource(
  count: number,
  padding: number,
  fillEnv: Record<string, string> = smallFill,
) {
  const f = guardFixture(fillEnv);
  await provision(f);
  const image = recovered(writableStore(f.storage), f.seal());
  expect(appendPortable(f, image, putRecords(1, count, padding))).toEqual({
    head: 1,
  });
  const buckets = await rebalance(f);
  return { f, buckets };
}

function resigned(
  target: Fixture,
  exported: Exported,
  members: readonly Member[],
  uploaded = exported.pages,
) {
  const { mac: _mac, ...unsigned } = exported.manifest;
  const manifest = trustedManifest(target.seal(), {
    ...unsigned,
    pages: members,
  });
  return {
    manifest,
    pin: digestBytes(canonicalJson(manifest)),
    pages: uploaded,
  };
}

test(
  "v3 bucket fill uses a production parameter that can only lower the default",
  () => {
    expect(bucketFillBytesFrom({})).toBe(BUCKET_FILL_BYTES);
    expect(BUCKET_FILL_BYTES).toBe(PAGE_BYTES / 2);
    expect(
      bucketFillBytesFrom({ FORGE_CLOUD_V3_BUCKET_FILL_BYTES: "1024" }),
    ).toBe(1024);
    expect(
      bucketFillBytesFrom({ FORGE_CLOUD_V3_BUCKET_FILL_BYTES: 1024 }),
    ).toBe(1024);
    for (const value of ["0", "-1", "1.5", "x", String(BUCKET_FILL_BYTES + 1)])
      expect(() =>
        bucketFillBytesFrom({ FORGE_CLOUD_V3_BUCKET_FILL_BYTES: value }),
      ).toThrow("FORGE_CLOUD_V3_BUCKET_FILL_BYTES");
    for (const value of [0, -1, 1.5, BUCKET_FILL_BYTES + 1])
      expect(() =>
        bucketFillBytesFrom({ FORGE_CLOUD_V3_BUCKET_FILL_BYTES: value }),
      ).toThrow("FORGE_CLOUD_V3_BUCKET_FILL_BYTES");
  },
  timeout,
);

test(
  "v3 bucketed pages double checkpoint cold-restart export and restore",
  async () => {
    const { f: source, buckets } = await bucketedSource(30, 180);
    using _source = source.db;
    expect(buckets).toBeGreaterThan(1);
    expect(bucketPages(source, "snapshot").length).toBe(buckets);
    expect(bucketPages(source, "directory").length).toBe(buckets);
    for (const page of [
      ...bucketPages(source, "directory"),
      ...bucketPages(source, "snapshot"),
    ])
      expect(Buffer.byteLength(page.body)).toBeLessThanOrEqual(PAGE_BYTES);
    source.restart();
    expect((await source.send(probe)).status).toBe(200);
    const exported = await exportBackup(source);
    const storedOrder = (id: string) => {
      const [kind, ordinal] = id.split(":");
      const order = kind === "directory" ? 0 : kind === "snapshot" ? 1 : 2;
      return order * 1000 + Number(ordinal);
    };
    expect(exported.pages.map(({ id }) => id)).toEqual(
      pages(source)
        .map(({ id }) => id)
        .sort((a, b) => storedOrder(a) - storedOrder(b)),
    );
    expect(exported.manifest.pages.map(({ id }) => id)).toEqual(
      exported.pages.map(({ id }) => id),
    );
    const target = guardFixture(env, {
      key: source.env.V3_SEAL_KEY as string,
    });
    using _target = target.db;
    const replies = await upload(target, exported, exported.pages);
    expect(replies.at(-1)).toMatchObject({
      status: 200,
      body: {
        ok: true,
        value: { page: exported.pages.length - 1, verified: true },
      },
    });
    target.restart();
    expect(await target.send("status")).toMatchObject({
      status: 200,
      body: { value: { initialized: true, stopped: true } },
    });
  },
  timeout,
);

test(
  "v3 ordinary checkpoint writes only the touched snapshot and directory bucket",
  async () => {
    const { f, buckets } = await bucketedSource(30, 180);
    using _f = f.db;
    expect(buckets).toBeGreaterThan(1);
    const image = recovered(writableStore(f.storage), f.seal());
    expect(appendPortable(f, image, putRecords(1, 1, 20, 2))).toEqual({
      head: 2,
    });
    const execute = f.storage.sql.exec.bind(f.storage.sql);
    const written: string[] = [];
    f.storage.sql.exec = (statement, ...bindings) => {
      if (
        statement.includes("INSERT OR REPLACE INTO cloud_v3_pages") &&
        typeof bindings[0] === "string"
      )
        written.push(bindings[0]);
      return execute(statement, ...bindings);
    };
    expect((await checkpoint(f)).value.more).toBe(false);
    const bucketWrites = written.filter(
      (id) => id.startsWith("directory:") || id.startsWith("snapshot:"),
    );
    expect(bucketWrites).toHaveLength(2);
    expect(bucketWrites[0]?.split(":")[0]).not.toBe(
      bucketWrites[1]?.split(":")[0],
    );
    expect(bucketWrites[0]?.split(":")[1]).toBe(bucketWrites[1]?.split(":")[1]);
    expect(bucketWrites[0]?.split(":")[1]).toBe(
      String(bucketOf("record", "r1", buckets)),
    );
    f.restart();
    expect((await f.send(probe)).status).toBe(200);
    const reread = recovered(writableStore(f.storage), f.seal());
    expect(
      readV3Value(writableStore(f.storage), reread, "record", "r1"),
    ).toEqual({ pad: "x".repeat(20) });
  },
  timeout,
);

test(
  "v3 bucket doubling survives a fault inside publication",
  async () => {
    const f = guardFixture(smallFill);
    using _f = f.db;
    await provision(f);
    const image = recovered(writableStore(f.storage), f.seal());
    expect(appendPortable(f, image, putRecords(1, 20, 180))).toEqual({
      head: 1,
    });
    const before = f.db
      .query<{ body: string; seal: string }, []>(
        "SELECT body, seal FROM cloud_v3_root WHERE id=1",
      )
      .get()!;
    const execute = f.storage.sql.exec.bind(f.storage.sql);
    let faulted = false;
    f.storage.sql.exec = (statement, ...bindings) => {
      if (!faulted && statement.startsWith("UPDATE cloud_v3_root SET body=")) {
        faulted = true;
        throw new Error("injected bucket doubling fault");
      }
      return execute(statement, ...bindings);
    };
    const refused = await f.send(`${probe}/checkpoint`, {});
    expect(refused.status).not.toBe(200);
    expect(faulted).toBe(true);
    expect(
      f.db
        .query<{ body: string; seal: string }, []>(
          "SELECT body, seal FROM cloud_v3_root WHERE id=1",
        )
        .get(),
    ).toEqual(before);
    f.storage.sql.exec = execute;
    await drain(f);
    expect(bucketPages(f, "directory").length).toBeGreaterThan(1);
    f.restart();
    expect((await f.send(probe)).status).toBe(200);
  },
  timeout,
);

test(
  "v3 restore refuses missing reordered and forged bucket pages",
  async () => {
    const { f: source } = await bucketedSource(30, 180);
    using _source = source.db;
    const exported = await exportBackup(source);
    const directoryOne = exported.manifest.pages.findIndex(
      ({ id }) => id === "directory:1",
    );
    expect(directoryOne).toBeGreaterThan(0);
    const expected = {
      missing: { status: 400, code: "RESTORE_INVALID_ROW", stage: 0 },
      reordered: { status: 400, code: "RESTORE_INVALID_ROW", stage: 0 },
      forged: { status: 400, code: "RESTORE_INVALID_ROW", stage: 1 },
    } as const;
    for (const kind of ["missing", "reordered", "forged"] as const) {
      const target = guardFixture(env, {
        key: source.env.V3_SEAL_KEY as string,
      });
      using _target = target.db;
      const members = structuredClone(exported.manifest.pages) as Member[];
      const uploaded = structuredClone(exported.pages);
      if (kind === "missing") {
        members.splice(directoryOne, 1);
        uploaded.splice(directoryOne, 1);
      } else if (kind === "reordered") {
        const member = members.splice(directoryOne, 1)[0]!;
        members.splice(0, 0, member);
        const page = uploaded.splice(directoryOne, 1)[0]!;
        uploaded.splice(0, 0, page);
      } else {
        members[directoryOne]!.hash = digestBytes("forged");
        uploaded[directoryOne]!.body = "[]";
      }
      const bundle = resigned(target, exported, members, uploaded);
      const replies = await upload(target, bundle, uploaded);
      expect(replies.at(-1), kind).toMatchObject({
        status: expected[kind].status,
        body: { ok: false, error: { code: expected[kind].code } },
      });
      expect(
        target.db
          .query<{ count: number }, []>(
            "SELECT count(*) AS count FROM sqlite_schema WHERE name='cloud_v3_restore'",
          )
          .get()?.count,
        kind,
      ).toBe(expected[kind].stage);
    }
  },
  timeout,
);

test(
  "v3 restore drops a hash-matched backup with swapped snapshot buckets",
  async () => {
    const { f: source, buckets } = await bucketedSource(30, 180);
    using _source = source.db;
    expect(buckets).toBeGreaterThan(1);
    const exported = await exportBackup(source);
    const first = exported.pages.find(({ id }) => id === "snapshot:0")!;
    const second = exported.pages.find(({ id }) => id === "snapshot:1")!;
    expect(first.body).not.toBe(second.body);
    const uploaded = exported.pages.map((page) =>
      page.id === "snapshot:0"
        ? { ...page, body: second.body }
        : page.id === "snapshot:1"
          ? { ...page, body: first.body }
          : page,
    );
    const members = exported.manifest.pages.map((member) => {
      const page = uploaded.find(({ id }) => id === member.id)!;
      return {
        ...member,
        bytes: Buffer.byteLength(page.body),
        hash: digestBytes(page.body),
      };
    });
    const target = guardFixture(env, {
      key: source.env.V3_SEAL_KEY as string,
    });
    using _target = target.db;
    const bundle = resigned(target, exported, members, uploaded);
    const replies = await upload(target, bundle, uploaded);
    expect(replies.at(-1)).toMatchObject({
      status: 400,
      body: { ok: false, error: { code: "RESTORE_INVALID_ROW" } },
    });
    expect(
      target.db
        .query<{ count: number }, []>(
          "SELECT count(*) AS count FROM sqlite_schema WHERE name='cloud_v3_restore'",
        )
        .get()?.count,
    ).toBe(0);
  },
  timeout,
);

test(
  "v3 restore drops the stage when the target bucket budget is smaller",
  async () => {
    const { f: source } = await bucketedSource(30, 500, env);
    using _source = source.db;
    const exported = await exportBackup(source);
    const target = guardFixture(
      { ...env, FORGE_CLOUD_V3_BUCKET_FILL_BYTES: "256" },
      { key: source.env.V3_SEAL_KEY as string },
    );
    using _target = target.db;
    const replies = await upload(target, exported, exported.pages);
    expect(replies.at(-1)).toMatchObject({
      status: 503,
      body: { ok: false, error: { code: "STORAGE_LIMIT_EXCEEDED" } },
    });
    expect(
      target.db
        .query<{ count: number }, []>(
          "SELECT count(*) AS count FROM sqlite_schema WHERE name='cloud_v3_restore'",
        )
        .get()?.count,
    ).toBe(0);
  },
  timeout,
);
