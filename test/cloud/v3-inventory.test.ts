import { expect, test, mock, setDefaultTimeout } from "bun:test";
import { timingSafeEqual } from "node:crypto";
import { createWorker } from "../../cloud/src/worker.ts";
import { publisher } from "../../cloud/src/v3-publisher.ts";
import { writableStore } from "../../cloud/src/store.ts";
import {
  SYNC_FIELDS,
  syncFields,
  syncFieldsDigest,
} from "../../src/blocks/work/v3-issue-digest.ts";
import {
  guardFixture,
  noWrites,
  probe,
  recovered,
  portableOf,
  portableUpload,
} from "./v3-project.fixture.ts";

setDefaultTimeout(5000);
if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });
const env = {
  FORGE_CLOUD_PROJECT: "a",
  FORGE_CLOUD_ID_PREFIX: "forge",
  ADMIN_TOKEN: "admin",
};
async function setup(restore = false, project = "a", now = Date.now()) {
  const f = guardFixture(env);
  if (restore) {
    const source = guardFixture(env);
    using _source = source.db;
    await source.send(probe, {});
    await source.send(probe + "/checkpoint", {});
    const portable = portableOf(source);
    const upload = portableUpload(f, portable);
    for (const i of portable.pages.keys())
      expect(await upload(i)).toMatchObject({ status: 200 });
  } else expect((await f.send(probe, {})).status).toBe(200);
  return inventoryClient(f, project, now);
}
function inventoryClient(
  f: ReturnType<typeof guardFixture>,
  project = "a",
  now = Date.now(),
) {
  const db = writableStore(f.storage);
  const grant = publisher(
    db,
    f.seal(),
    project,
    "owner",
    { action: "create", source: "store-a", ttlMs: 60000 },
    now,
  );
  if (!grant || !("token" in grant)) throw new Error("Missing publisher");
  const token = grant.token;
  const get = mock(() => ({ fetch: f.fetch }));
  const call = async (
    login = token,
    source = "store-a",
    query = "",
    name = "a",
  ) => {
    const response = await createWorker(undefined, undefined, true).fetch(
      new Request("https://fixture.example/p/" + name + "/inventory" + query, {
        headers: {
          "X-Forge-Publisher-Source": source,
          ...(login ? { authorization: "Bearer " + login } : {}),
        },
      }),
      { ...env, PROJECTS: { idFromName: (name) => name, get } },
    );
    expect(response.headers.get("cache-control")).toBe("no-store");
    return { status: response.status, body: await response.json() };
  };
  return { f, db, call, get };
}
for (const restore of [false, true])
  test("empty inventory is read only, restored=" + restore, async () => {
    const { f, call } = await setup(restore);
    using _db = f.db;
    const effects = f.observeEffects();
    const result = await call();
    expect(result).toMatchObject({
      status: 200,
      body: { value: { items: [], truncated: false } },
    });
    expect(result.body).not.toHaveProperty("value.cursor");
    expect((await call(undefined, "wrong")).status).toBe(403);
    expect(effects()).toEqual(noWrites);
  });
test("publisher scope and admission", async () => {
  const { f, db, call, get } = await setup();
  using _db = f.db;
  expect(
    (await call(undefined, undefined, "", "b")).status,
  ).toBeGreaterThanOrEqual(400);
  expect(get).not.toHaveBeenCalled();
  expect((await call("")).status).toBe(401);
  for (const login of ["admin", "fct_device", "oauth"])
    expect(await call(login)).toMatchObject({
      status: 403,
      body: { error: { code: "AUTH_FORBIDDEN" } },
    });
  f.restart(false);
  expect((await call()).status).toBe(409);
  f.restart();
  publisher(db, f.seal(), "a", undefined, { action: "revoke" }, Date.now());
  expect((await call()).status).toBe(401);
  expect((await (await setup(false, "b")).call()).status).toBe(403);
  expect(
    (await (await setup(false, "a", Date.now() - 70000)).call()).status,
  ).toBe(401);
});
test("invalid limits and cursors", async () => {
  const { call } = await setup();
  for (const q of [
    "limit=0",
    "limit=501",
    "limit=2.5",
    "limit=1&limit=2",
    "cursor=!!!",
    "cursor=" + "a".repeat(513),
    "cursor=e30",
  ])
    expect(await call(undefined, undefined, "?" + q)).toMatchObject({
      status: 400,
      body: { error: { code: "INPUT_INVALID" } },
    });
});
const issue = (n: number) => ({
  id: "work-" + n,
  title: "issue",
  labels: [],
  dependsOn: [],
  createdAt: "2026-01-01",
  status: "open",
  revision: 9,
});
for (const limit of [4, 500])
  test("numeric pages and snapshot fences " + limit, async () => {
    const { inventoryPageV3 } = await import("../../cloud/src/v3-inventory.ts");
    const { db, f } = await setup();
    using _db = f.db;
    const image = recovered(db, f.seal());
    const count = limit === 4 ? 15 : 501;
    const start = limit === 4 ? 0 : Number.MAX_SAFE_INTEGER - count;
    const keys = Array.from({ length: count }, (_, i) => start + i + 1);
    for (const n of keys.toReversed())
      image.entries.record.set(
        "r" + n,
        n === 7
          ? { deleted: true, revision: 10 }
          : { value: issue(n), revision: Number.MAX_SAFE_INTEGER },
      );
    const query = new URLSearchParams({ limit: String(limit) });
    const seen = [];
    do {
      const page = inventoryPageV3(db, image, "forge", query);
      expect(JSON.stringify(page).length).toBeLessThan(256 * 1024);
      seen.push(...page.items);
      if (!page.cursor) break;
      expect(page.items).toHaveLength(limit);
      query.set("cursor", page.cursor);
      for (const changed of [
        { ...image, head: image.head + 1 },
        { ...image, root: { ...image.root, restoreEpoch: "different" } },
      ]) {
        let failure: unknown;
        try {
          inventoryPageV3(db, changed, "forge", query);
        } catch (error) {
          failure = error;
        }
        expect(failure).toMatchObject({ error: { code: "STALE_SNAPSHOT" } });
      }
    } while (seen.length < count);
    expect(seen).toEqual(
      keys.map((n) => ({
        collection: "record",
        key: "r" + n,
        ...(n === 7
          ? { deleted: true, revision: 10 }
          : {
              revision: Number.MAX_SAFE_INTEGER,
              digest: syncFieldsDigest({ ...issue(n), revision: 2 }, "forge"),
            }),
      })),
    );
  });

const full = {
  ...issue(1),
  labels: ["cloud"],
  dependsOn: ["work-2"],
  parent: "work-3",
  updatedAt: "2026-01-02",
};
test("only synced fields change the inventory digest", async () => {
  const { inventoryPageV3 } = await import("../../cloud/src/v3-inventory.ts");
  const { db, f } = await setup();
  using _db = f.db;
  const image = recovered(db, f.seal());
  const digestOf = (value: object) => {
    image.entries.record.set("r1", { value, revision: 1 });
    const { items } = inventoryPageV3(
      db,
      image,
      "forge",
      new URLSearchParams(),
    );
    return (items[0] as { digest: string }).digest;
  };
  const digest = digestOf(full);
  expect(digest).toBe(syncFieldsDigest(syncFields(full, "forge"), "forge"));
  for (const hosted of [
    { body: "One description" },
    { body: "Another description" },
    { kind: "bug" },
    { updatedBy: { kind: "human", id: "someone" } },
    { expectedFiles: ["a"], actualFiles: ["b"], filesAt: "2026-01-03" },
  ])
    expect(digestOf({ ...full, ...hosted })).toBe(digest);
  const { parent: _parent, ...orphan } = full;
  for (const changed of [
    { ...full, id: "work-9" },
    { ...full, title: "other" },
    { ...full, status: "closed" },
    { ...full, labels: [] },
    { ...full, dependsOn: [] },
    orphan,
    { ...full, createdAt: "2026-01-04" },
    { ...full, updatedAt: "2026-01-04" },
  ])
    expect(digestOf(changed)).not.toBe(digest);
  expect(syncFieldsDigest(full, "other")).not.toBe(digest);
});
test("synced fields leave out close text and everything not listed", () => {
  const closed = {
    ...full,
    status: "closed",
    body: "private",
    closeReason: "private",
    withoutReceipt: "private",
  };
  const sent = syncFields(closed, "forge");
  expect(Object.keys(sent)).toEqual([...SYNC_FIELDS]);
  expect(JSON.stringify(sent)).not.toContain("private");
  expect(syncFieldsDigest(sent, "forge")).toBe(
    syncFieldsDigest(closed, "forge"),
  );
  expect(() => syncFields({ ...full, title: 1 }, "forge")).toThrow();
});

test("commits invalidate the HTTP cursor and malformed continuations fail closed", async () => {
  const { f, call } = await setup();
  using _db = f.db;
  const create = async (n: number) =>
    expect(
      await f.send(
        probe + "/command",
        {
          op: "issue.create",
          requestId: "create-" + n,
          input: { title: "Issue " + n },
          context: { actor: { kind: "agent", id: "fixture" } },
        },
        {
          "X-Forge-Owner": "laptop",
          "X-Forge-Owner-Expires": String(Date.now() + 7200000),
        },
      ),
    ).toMatchObject({ status: 200 });
  await create(1);
  await create(2);
  const first = await call(undefined, undefined, "?limit=1");
  expect(first).toMatchObject({
    status: 200,
    body: { value: { items: [{ key: "r1" }], truncated: true } },
  });
  const { cursor } = (first.body as { value: { cursor: string } }).value;
  const read = (raw: string) => call(undefined, undefined, "?cursor=" + raw);
  expect((await read(cursor + "A")).status).toBe(400);
  await create(3);
  expect(await read(cursor)).toMatchObject({
    status: 409,
    body: { error: { code: "STALE_SNAPSHOT" } },
  });
});
test("cold inventory reads the signed R2 restore", async () => {
  const objects = new Map<string, Uint8Array>();
  const bindings = {
    ...env,
    FORGE_V3_PORTABLE_R2: {
      put(key: string, bytes: Uint8Array) {
        objects.set(key, bytes.slice());
        return Promise.resolve({});
      },
      get(key: string) {
        const bytes = objects.get(key);
        return Promise.resolve(
          bytes
            ? {
                size: bytes.length,
                arrayBuffer: () => Promise.resolve(bytes.slice().buffer),
              }
            : null,
        );
      },
    },
  };
  const source = guardFixture(bindings);
  using _source = source.db;
  await source.send(probe, {});
  expect(
    await source.send(
      probe + "/command",
      {
        op: "issue.create",
        requestId: "create",
        input: { title: "Signed issue" },
        context: { actor: { kind: "agent", id: "fixture" } },
      },
      {
        "X-Forge-Owner": "laptop",
        "X-Forge-Owner-Expires": String(Date.now() + 7200000),
      },
    ),
  ).toMatchObject({ status: 200 });
  await source.send(probe + "/checkpoint", {});
  const exported = await source.send("export", {
    projectIdentity: "9b8a7c6d-5e4f-4a3b-9c2d-1e0f2a3b4c5d",
  });
  expect(exported).toMatchObject({ status: 200 });
  const { pin, r2Key } = (
    exported.body as { value: { pin: string; r2Key: string } }
  ).value;
  const target = guardFixture(bindings, {
    key: String(source.env.V3_SEAL_KEY),
    id: source.seal().scope,
  });
  using _target = target.db;
  expect(
    await target.send("restore", {
      format: "forge-cloud-portable-r2/1",
      pin,
      r2Key,
    }),
  ).toMatchObject({ status: 200 });
  const { call } = inventoryClient(target);
  target.restart();
  const effects = target.observeEffects();
  expect(await call()).toMatchObject({
    status: 200,
    body: { value: { items: [{ key: "r1" }] } },
  });
  expect(effects()).toEqual(noWrites);
});
test("configured OAuth refuses inventory and apply before OAuth or object lookup", async () => {
  await import("../adapters/workers-oauth/harness.ts");
  const { createConfiguredWorker } =
    await import("../../cloud/src/adapters/workers-oauth/compose.ts");
  const worker = createConfiguredWorker();
  for (const [method, route, token] of [
    ["GET", "inventory", "oauth"],
    ["GET", "inventory", "admin"],
    ["POST", "apply", "oauth"],
    ["POST", "apply", "admin"],
  ] as const) {
    const response = await worker.fetch(
      new Request("https://fixture.example/p/a/" + route, {
        method,
        headers: { authorization: "Bearer " + token },
      }),
      {
        ...env,
        PROJECTS: {
          idFromName: (name) => name,
          get: () => {
            throw new Error("Unexpected lookup");
          },
        },
      },
    );
    expect(response.status).toBe(403);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({
      error: { code: "AUTH_FORBIDDEN" },
    });
  }
});
