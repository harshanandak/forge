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
      exec: (statement, ...args) => {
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
test("changing configured owner invalidates old publisher token and allows new owner create", async () => {
  for (const next of [
    { subject: "new-person" },
    { issuer: "https://other.example.org" },
  ]) {
    const { db, manage, publish, env } = fixture();
    const oldToken = (
      (await (await manage("create")).json()) as { token: string }
    ).token;
    const upload = (
      (await (await publish(oldToken)).json()) as { upload: string }
    ).upload;
    expect(
      (
        await publish(oldToken, {
          action: "chunk",
          upload,
          index: 0,
          records: [record],
        })
      ).status,
    ).toBe(200);
    const snapshot = () => ({
      uploads: db.query("SELECT * FROM uploads").all(),
      records: db.query("SELECT * FROM records").all(),
      chunks: db.query("SELECT * FROM chunks").all(),
    });
    const before = snapshot();
    env.FORGE_MIRRORS = [{ ...pin, ...next }];
    if (next.issuer) env.CLERK_ISSUER = next.issuer;
    for (const payload of [
      begin,
      {
        action: "chunk",
        upload,
        index: 1,
        records: [{ ...record, key: "forge/work/issue:work-2" }],
      },
      { action: "abandon", upload },
    ])
      expect((await publish(oldToken, payload)).status).toBe(403);
    expect(snapshot()).toEqual(before);
    const created = await managePublisher(
      env,
      pin.name,
      await login(next),
      "create",
      Date.now() + 60000,
    );
    expect(created.status).toBe(200);
    const nextToken = ((await created.json()) as { token: string }).token;
    expect((await publish(nextToken)).status).toBe(200);
  }
}, 5000);
