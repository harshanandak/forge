import { expect, test, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import {
  managePublisher,
  Mirror,
  readMirror,
} from "../../cloud/src/mirror/index.ts";
import type { DurableStorage } from "../../cloud/src/store.ts";
import { testIdentityVerifier } from "../contract/lib/identity-verifier.ts";

const pin = {
  name: "~local",
  issuer: "https://login.example.org",
  subject: "person",
  source: "11111111-1111-4111-8111-111111111111",
};
const claims = {
  issuer: pin.issuer,
  subject: pin.subject,
  audience: "web",
  authenticatedAt: 0,
  expiresAt: Date.now() + 60000,
};
async function login(
  changes: Partial<typeof claims> & { agent?: { id: string } } = {},
) {
  const proof = await testIdentityVerifier(
    new Map([["proof", { ...claims, ...changes }]]),
  ).verify("proof", "web", Date.now());
  if (!proof.ok) throw new Error("fixture");
  return proof.identity;
}
function fixture(name = pin.name) {
  const calls: Request[] = [];
  const id = { name, toString: () => name };
  const env = {
    FORGE_MIRRORS: [{ ...pin, name }],
    CLERK_ISSUER: pin.issuer,
    CLERK_CLIENT_ID: "web",
    MIRROR_INTERNAL_KEY: "x".repeat(32),
    MIRRORS: {
      idFromName: (name: string) => ({ name, toString: () => name }),
      get: () => ({
        async fetch(request: Request): Promise<Response> {
          calls.push(
            new Request(request.url, {
              method: request.method,
              body: await request.clone().text(),
            }),
          );
          return object.fetch(request);
        },
      }),
    },
  };
  const db = new Database(":memory:");
  const storage: Pick<DurableStorage, "sql" | "transactionSync"> = {
    sql: {
      exec(statement, ...args) {
        const rows = db
          .query(statement)
          .all(
            ...args.map((v) =>
              v instanceof ArrayBuffer ? new Uint8Array(v) : v,
            ),
          ) as Record<string, unknown>[];
        return { toArray: () => rows };
      },
    },
    transactionSync<T>(fn: () => T) {
      return db.transaction(fn)();
    },
  };
  const object = new Mirror({ id, storage }, env);
  const manage = async (action: string, expires = Date.now() + 60000) =>
    managePublisher(env, id.name, await login(), action, expires);
  const issue = async () =>
    ((await (await manage("replace")).json()) as { token: string }).token;
  const publish = (token: string, data: unknown = begin, source = pin.source) =>
    object.fetch(
      new Request("https://mirror.internal/publish", {
        method: "POST",
        headers: {
          authorization: "Bearer " + token,
          "x-mirror-source": source,
        },
        body: JSON.stringify(data),
      }),
    );
  return { db, manage, issue, publish, env, calls, object };
}
const begin = {
  base: 0,
  changes: 2,
  heldBack: 0,
  excluded: 0,
  action: "begin",
  count: 2,
  digest: "a".repeat(64),
  observed: 1,
};
const record = {
  collection: "issue",
  key: "forge/work/issue:work-1",
  revision: 1,
  body: { title: "private" } as object,
};
test("only signed owner management can rotate or revoke publisher access", async () => {
  const { env, calls, object, issue, publish, db, manage } = fixture();
  for (const identity of [
    await login({ subject: "other" }),
    await login({ agent: { id: "agent" } }),
  ])
    expect(
      (
        await managePublisher(
          env,
          pin.name,
          identity,
          "replace",
          Date.now() + 60000,
        )
      ).status,
    ).toBe(404);
  await readMirror(env, pin.name, await login());
  expect(
    (
      await object.fetch(
        new Request("https://mirror.internal/credential", {
          method: "POST",
          body: await calls[0]!.text(),
        }),
      )
    ).status,
  ).toBe(404);
  const log = spyOn(console, "log");
  try {
    const first = ((await (await manage("create")).json()) as { token: string })
      .token;
    expect((await manage("create")).status).toBe(400);
    expect((await publish(first)).status).toBe(200);
    const token = await issue();
    for (const wrong of [
      first,
      "device",
      "agent",
      "member",
      "admin",
      await fixture("~other").issue(),
    ]) {
      const result = await publish(wrong);
      expect(result.status).toBe(403);
      expect((await result.text()).includes(wrong)).toBe(false);
    }
    expect((await publish(token, begin, "other")).status).toBe(403);
    for (const table of ["publisher", "uploads", "records", "chunks"])
      expect(
        JSON.stringify(db.query("SELECT * FROM " + table).all()).includes(
          token,
        ),
      ).toBe(false);
    expect(JSON.stringify(log.mock.calls).includes(token)).toBe(false);
    db.run("UPDATE publisher SET expires=0");
    expect((await publish(token)).status).toBe(403);
    const last = await issue();
    expect((await manage("revoke")).status).toBe(200);
    expect((await publish(last)).status).toBe(403);
  } finally {
    log.mockRestore();
  }
}, 5000);
test("staging is private, bounded, idempotent and isolated across uploads and epochs", async () => {
  const { issue, publish, db, env } = fixture();
  let token = await issue();
  const start = async () =>
    ((await (await publish(token)).json()) as { upload: string }).upload;
  const upload = await start();
  const chunk = { action: "chunk", upload, index: 0, records: [record] };
  const status = async (data: unknown) => (await publish(token, data)).status;
  for (const bad of [
    { ...record, key: "bad" },
    { ...record, collection: "lease" },
    { ...record, digest: "fake" },
    { ...record, body: "x".repeat(1048576) },
  ])
    expect(await status({ ...chunk, records: [bad] })).toBe(400);
  expect(await status({ ...chunk, index: 2 })).toBe(400);
  expect(
    await status({
      ...chunk,
      records: Array.from({ length: 101 }, () => record),
    }),
  ).toBe(400);
  expect(await status(chunk)).toBe(200);
  expect(await status(chunk)).toBe(200);
  expect(
    await status({ ...chunk, records: [{ ...record, revision: 2 }] }),
  ).toBe(400);
  expect(db.query("SELECT * FROM records").all()).toHaveLength(1);
  expect(await (await readMirror(env, pin.name, await login())).text()).toBe(
    "not ready",
  );
  const next = await start();
  expect(await status(chunk)).toBe(400);
  expect(db.query("SELECT * FROM records").all()).toHaveLength(0);
  expect(await status({ action: "abandon", upload: next })).toBe(200);
  expect(await status({ ...chunk, upload: next })).toBe(400);
  const old = await start();
  token = await issue();
  expect(await status({ ...chunk, upload: old })).toBe(400);
  const stale = await start();
  db.run("UPDATE uploads SET started=0");
  expect(await status({ ...chunk, upload: stale })).toBe(400);
  expect(db.query("SELECT * FROM uploads").all()).toHaveLength(0);
}, 5000);

function inventory(rows: (typeof record)[]) {
  const hash = (s: string) =>
    new Bun.CryptoHasher("sha256").update(s).digest("hex");
  const sums = mirrorDigest(hash);
  return sums.inventory(
    rows.map(({ key, revision, body }) => ({
      key,
      revision,
      digest: sums.record(body),
    })),
  );
}
async function session(f = fixture()) {
  const token = await f.issue();
  const send = (data: unknown) => f.publish(token, data);
  const start = async (
    base: number,
    rows: (typeof record)[],
    changes: unknown[],
    overrides = {},
  ) => {
    const response = await send({
      ...begin,
      base,
      count: rows.length,
      digest: inventory(rows),
      changes: changes.length,
      ...overrides,
    });
    expect(response.status).toBe(200);
    const { upload } = (await response.json()) as { upload: string };
    for (let i = 0; i < changes.length; i += 100)
      expect(
        (
          await send({
            action: "chunk",
            upload,
            index: i / 100,
            records: changes.slice(i, i + 100),
          })
        ).status,
      ).toBe(200);
    return () => send({ action: "commit", upload });
  };
  const writes = () =>
    Number(
      f.db.query<{ n: number }, []>("SELECT total_changes() AS n").get()?.n,
    );
  return { ...f, send, start, writes };
}
test("large inventory, ten updates, replay and observation have bounded commit writes", async () => {
  const { start, writes, db } = await session();
  const rows = Array.from({ length: 15000 }, (_, i) => ({
    ...record,
    key: "forge/work/issue:work-" + (i + 1),
  }));
  const first = await start(0, rows, rows);
  expect(await (await first()).json()).toMatchObject({
    generation: 1,
    count: 15000,
  });
  for (const r of rows.slice(0, 10)) r.revision++;
  const change = await start(1, rows, rows.slice(0, 10));
  let before = writes();
  const receipt = await (await change()).json();
  expect(receipt).toMatchObject({ generation: 2, digest: inventory(rows) });
  expect(writes() - before).toBe(12);
  before = writes();
  expect(await (await change()).json()).toEqual(receipt);
  expect(writes()).toBe(before);
  const empty = await start(2, rows, [], {
    observed: 99,
    heldBack: 3,
    excluded: 4,
  });
  before = writes();
  expect(await (await empty()).json()).toMatchObject({
    generation: 2,
    observed: 99,
  });
  expect(writes() - before).toBe(2);
  expect(db.query("SELECT heldBack,excluded FROM state").get()).toEqual({
    heldBack: 3,
    excluded: 4,
  });
  expect(db.query("SELECT count(*) AS n FROM live").get()).toEqual({
    n: 15000,
  });
}, 30000);
test("incomplete, superseded and inconsistent uploads preserve live until verified deletion", async () => {
  const { start, send, db } = await session();
  const old = await start(0, [record], [record]);
  const win = await start(0, [record], [record]);
  expect((await win()).ok).toBe(true);
  expect((await old()).ok).toBe(false);
  expect(await (await send(begin)).json()).toMatchObject({
    reason: "stale_base",
  });
  const deletion = {
    collection: record.collection,
    key: record.key,
    revision: 2,
    deleted: true,
  };
  for (const patch of [
    { changes: 2 },
    { digest: begin.digest },
    { count: 1 },
  ]) {
    expect((await (await start(1, [], [deletion], patch))()).ok).toBe(false);
    expect(db.query("SELECT key FROM live").all()).toEqual([
      { key: record.key },
    ]);
    expect(db.query("SELECT generation FROM state").get()).toEqual({
      generation: 1,
    });
  }
  expect((await (await start(1, [], [deletion]))()).ok).toBe(true);
  expect(db.query("SELECT * FROM live").all()).toEqual([]);
}, 5000);
test("rotation, expiry and owner deletion fence late commits and recreation advances generation", async () => {
  for (const action of ["replace", "expire", "delete"]) {
    const { start, db, manage, publish } = await session();
    const commit = await start(0, [record], [record]);
    if (action === "expire") db.run("UPDATE publisher SET expires=0");
    else expect((await manage(action)).ok).toBe(true);
    expect((await commit()).status).toBe(403);
    if (action === "delete") {
      const { token } = (await (await manage("create")).json()) as {
        token: string;
      };
      expect((await publish(token, begin)).status).toBe(409);
      expect((await publish(token, { ...begin, base: 1 })).ok).toBe(true);
    }
  }
}, 5000);
test("owner deletion hides a published inventory and requires bounded draining before restart", async () => {
  const f = reader();
  const { start, db, manage, env } = await session(f);
  const rows = Array.from({ length: 501 }, (_, i) => ({
    ...record,
    key: "forge/work/issue:work-" + (i + 1),
  }));
  const commit = await start(0, rows, rows);
  expect((await commit()).ok).toBe(true);
  expect(
    (
      await managePublisher(
        env,
        pin.name,
        await login({ subject: "other" }),
        "delete",
        0,
      )
    ).status,
  ).toBe(404);
  expect(await (await manage("delete")).json()).toEqual({ pending: true });
  expect((await f.read("issue.list")).error.code).toBe("MIRROR_DELETED");
  expect(db.query("SELECT key FROM live").all()).toHaveLength(1);
  expect(db.query("SELECT 1 FROM state WHERE deleted>0").all()).toHaveLength(1);
  expect((await commit()).status).toBe(403);
  expect((await manage("create")).ok).toBe(false);
  expect(await (await manage("delete")).json()).toEqual({ pending: false });
  for (const table of ["live", "records", "uploads", "chunks", "publisher"])
    expect(db.query("SELECT * FROM " + table).all()).toHaveLength(0);
  expect((await manage("create")).ok).toBe(true);
  expect((await f.read("issue.list")).error.code).toBe("MIRROR_UNPUBLISHED");
  expect(db.query("SELECT generation FROM state").get()).toEqual({
    generation: 2,
  });
}, 10000);
test("only the newest twenty receipts replay", async () => {
  const { start, db, writes } = await session();
  const first = await start(0, [record], [record]);
  expect((await first()).ok).toBe(true);
  const rest = [];
  for (let i = 0; i < 20; i++) {
    const commit = await start(1, [record], [], { observed: i + 2 });
    rest.push({ commit, receipt: await (await commit()).json() });
  }
  expect(
    db.query("SELECT receipt FROM uploads WHERE receipt IS NOT NULL").all(),
  ).toHaveLength(20);
  const before = writes();
  expect(await (await first()).json()).toEqual({ reason: "unknown_upload" });
  for (const { commit, receipt } of rest)
    expect(await (await commit()).json()).toEqual(receipt);
  expect(writes()).toBe(before);
}, 10000);
import { timingSafeEqual } from "node:crypto";
import { guardFixture, newKey, probe } from "./v3-project.fixture.ts";

import { mirrorDigest } from "../../src/mirror-digest.ts";
function reader(f = fixture()) {
  const rows: (typeof record)[] = [];
  const add = (collection: string, key: string, body: object) =>
    rows.push({ collection, key: "forge/work/" + key, revision: 1, body });
  const publishRows = async () => {
    const { start } = await session(f);
    const commit = await start(0, rows, rows, {
      observed: Date.now(),
      heldBack: 1,
      excluded: 2,
    });
    expect((await commit()).status).toBe(200);
  };
  const env = {
    ...f.env,
    FORGE_MIRRORS: [
      Object.assign(f.env.FORGE_MIRRORS[0]!, { idPrefix: "forge" }),
    ],
  };
  const read = async (op: string, input: object = {}) =>
    (await (
      await readMirror(env, pin.name, await login(), { op, input })
    ).json()) as {
      result: { next?: string; items: object[] };
      mirror: object;
      error: { code: string };
    };
  return { ...f, read, add, publishRows };
}
test("signed mirror matches hosted issue reads without writing", async () => {
  if (!("timingSafeEqual" in crypto.subtle))
    Object.defineProperty(crypto.subtle, "timingSafeEqual", {
      value: timingSafeEqual,
    });
  const f = guardFixture({
    FORGE_CLOUD_PROJECT: "a",
    FORGE_CLOUD_ID_PREFIX: "forge",
    ADMIN_TOKEN: newKey(),
  });
  expect((await f.send(probe, {})).status).toBe(200);
  const token = (
    await f.send("devices", {
      device: "laptop",
      session: "fixture",
      ttlMs: 3600000,
    })
  ).body as { value: { token: string } };
  const run = async (op: string, input: object) => {
    const reply = await f.send(
      "command",
      {
        op,
        input,
        requestId: op.replace(".", "-"),
        context: {
          actor: { kind: "agent", id: "fixture" },
          ...(op === "issue.claim"
            ? { session: { id: "fixture" } }
            : op === "issue.link" || op === "issue.release"
              ? { session: { id: "fixture" }, leaseGeneration: 1 }
              : {}),
        },
      },
      { authorization: "Bearer " + token.value.token },
    );
    expect(reply.status).toBe(200);
    return (reply.body as { result: Record<string, unknown> }).result;
  };
  const { read, db, add, publishRows } = reader();

  const id = "forge-1";
  await run("issue.create", { title: "Mirror" });
  await run("issue.comment", { id, body: "Message" });
  await run("issue.claim", { id, ttlSeconds: 60 });
  await run("issue.link", {
    id,
    relation: "references",
    url: "https://example.org/a",
  });
  await run("issue.release", { id });
  const {
    updatedAt,
    revision: _revision,
    ...value
  } = await run("issue.show", { id });
  add("issue", "issue:work-1", {
    updatedAt,
    value: { ...value, id: "work-1" },
  });
  for (const kind of ["comment", "link"]) {
    const result = await run("issue." + kind + "s", { id });
    const [record] = result.records as {
      key: string;
      value: object;
      updatedAt: string;
      updatedBy: object;
    }[];
    add(kind, record!.key, {
      updatedAt: record!.updatedAt,
      value: { ...record!.value, updatedBy: record!.updatedBy },
    });
  }
  await publishRows();
  db.run("PRAGMA query_only=ON");
  for (const op of [
    "issue.show",
    "issue.comments",
    "issue.links",
    "issue.list",
    "issue.ready",
    "issue.blocked",
  ]) {
    const input = ["issue.show", "issue.comments", "issue.links"].includes(op)
      ? { id }
      : {};
    expect<unknown>((await read(op, input)).result).toEqual(
      await run(op, input),
    );
  }
}, 30000);
test("mirror publication status, generation paging, anonymous claims and held dependencies", async () => {
  const { read, db, add, publishRows } = reader();
  expect((await read("issue.list")).error.code).toBe("MIRROR_UNPUBLISHED");

  const updatedAt = new Date().toISOString();
  for (const id of ["work-1", "work-2"])
    add("issue", "issue:" + id, {
      updatedAt,
      value: {
        id,
        title: id,
        status: "open",
        labels: [],
        dependsOn: id === "work-2" ? ["work-3"] : [],
        createdAt: updatedAt,
      },
    });
  const expiresAt = new Date(Date.now() + 600000).toISOString();
  add("lease", "lease/issue:work-1", { subject: "issue:work-1", expiresAt });
  await publishRows();
  const ready = await read("issue.ready");
  expect(ready.mirror).toHaveProperty("claims", {});
  expect(ready).toMatchObject({
    result: { items: [] },
    mirror: { stale: false, heldBack: 1, excluded: 2 },
  });
  expect((await read("issue.blocked")).result.items).toMatchObject([
    { dependsOn: ["forge-3"] },
  ]);
  const show = await read("issue.show", { id: "forge-1" });
  expect(show.mirror).toMatchObject({ claims: { "forge-1": expiresAt } });
  expect(show.result).not.toHaveProperty("lease");
  const input = { order: "id", limit: 1 };
  const after = (await read("issue.list", input)).result.next;
  expect(after).toBeDefined();
  expect(
    (await read("issue.list", { ...input, after })).result.items,
  ).toMatchObject([{ id: "forge-2" }]);
  db.run("UPDATE state SET generation=2,observed=observed-301000");
  expect((await read("issue.list", { ...input, after })).error.code).toBe(
    "MIRROR_GENERATION_CHANGED",
  );
  expect(await read("issue.ready")).toMatchObject({
    result: { items: [{ id: "forge-1" }] },
    mirror: { stale: true, claims: "unknown", mayIncludeClaimed: true },
  });
  db.run("UPDATE state SET deleted=1");
  expect((await read("issue.list")).error.code).toBe("MIRROR_DELETED");
}, 5000);
test("signed reads bind operation, input and endpoint", async () => {
  const { read, calls, object, manage } = reader();
  await read("issue.list");
  const request = calls[0]!;
  const body = (await request.json()) as { command: object };
  const replay = async (data: unknown, url = request.url) =>
    expect(
      (
        await object.fetch(
          new Request(url, { method: "POST", body: JSON.stringify(data) }),
        )
      ).status,
    ).toBe(404);
  await replay({ ...body, mac: Array(32).fill(0) });
  await replay({ ...body, command: { ...body.command, op: "issue.ready" } });
  await replay({ ...body, command: { ...body.command, input: { limit: 2 } } });
  await replay(body, "https://mirror.internal/credential");
  await manage("create");
  await replay(await calls[1]!.json());
}, 5000);
