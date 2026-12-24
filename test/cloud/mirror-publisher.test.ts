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
  action: "begin",
  count: 2,
  digest: "a".repeat(64),
  observed: 1,
};
const record = {
  collection: "issue",
  key: "forge/work/issue:work-1",
  revision: 1,
  body: { title: "private" },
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

import { timingSafeEqual } from "node:crypto";
import { guardFixture, newKey, probe } from "./v3-project.fixture.ts";

function published(db: Database) {
  db.run(
    "CREATE TABLE live(collection TEXT,key TEXT,body TEXT,digest TEXT,revision INTEGER,PRIMARY KEY(collection,key))",
  );
  db.run(
    "CREATE TABLE state(generation INTEGER,digest TEXT,count INTEGER,observed INTEGER,published INTEGER,held INTEGER,excluded INTEGER,upload TEXT,deleted INTEGER)",
  );
  db.run("INSERT INTO state VALUES(1,'d',2,?,?,1,0,'u',NULL)", [
    Date.now(),
    Date.now(),
  ]);
  return (kind: string, key: string, body: object) =>
    db.run("INSERT INTO live VALUES(?,?,?,'d',1)", [
      kind,
      "forge/work/" + key,
      JSON.stringify(body),
    ]);
}
function reader() {
  const f = fixture();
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
  return { ...f, read };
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
  const { read, db } = reader();
  const add = published(db);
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
  const { read, db } = reader();
  expect((await read("issue.list")).error.code).toBe("MIRROR_UNPUBLISHED");
  const add = published(db);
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
  expect(await read("issue.ready")).toMatchObject({
    result: { items: [] },
    mirror: { stale: false, held: 1 },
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
