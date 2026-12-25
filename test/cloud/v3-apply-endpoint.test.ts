import { timingSafeEqual } from "node:crypto";
import { afterEach, beforeEach, expect, setDefaultTimeout } from "bun:test";
import { setSystemTime, test } from "bun:test";
import { ADMIN_ROUTES, Project } from "../../cloud/src/project.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { applyV3 } from "../../cloud/src/v3-apply.ts";
import {
  checkpointV3,
  digestImageProjection,
} from "../../cloud/src/v3-checkpoint.ts";
import { GROWTH_REQUEST_KEY } from "../../cloud/src/v3-maintenance.ts";
import { authorize, publisher } from "../../cloud/src/v3-publisher.ts";
import { syncEpoch } from "../../cloud/src/v3-push.ts";
import { showV3Issue } from "../../cloud/src/v3-reads.ts";
import { append, bucketOf, publishV3 } from "../../cloud/src/v3-store.ts";
import { createWorker } from "../../cloud/src/worker.ts";
import { REPLAY_ENDED_MESSAGE } from "../../src/contract/retry-key.ts";
import { syncFieldsDigest } from "../../src/blocks/work/v3-issue-digest.ts";
import {
  guardFixture,
  noWrites,
  portableOf,
  portableUpload,
  probe,
  recovered,
} from "./v3-project.fixture.ts";

setDefaultTimeout(30_000);
if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });
const time = Date.parse("2026-12-25T00:00:00.000Z");
const DAY = 86_400_000;
const createdAt = new Date(time - DAY).toISOString();
beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

type Fixture = ReturnType<typeof guardFixture>;
type Value = Record<string, unknown>;
type Reply = { status: number; body: Value };
const refused = (status: number, code: string, message?: string) => ({
  status,
  body: { ok: false, error: { code, ...(message && { message }) } },
});
const invalid = refused(400, "INPUT_INVALID");
const conflict = refused(
  409,
  "INPUT_CONFLICT",
  "Issue batch conflicts with stored records",
);
const stale = refused(409, "STALE_SNAPSHOT");

const issue = (n: number, extra: Value = {}): Value => ({
  id: `work-${n}`,
  title: `Issue ${n}`,
  status: "open",
  labels: [],
  dependsOn: [],
  createdAt,
  ...extra,
});
const put = (n: number, revision = 1, extra: Value = {}, prefix = "forge") => {
  const value = issue(n, extra);
  const digest = syncFieldsDigest(value, prefix);
  return { key: `r${n}`, op: "put", revision, digest, value };
};
const remove = (n: number, revision: number) => ({
  key: `r${n}`,
  op: "delete",
  revision,
});

function grantOf(f: Fixture, action = "create", ttlMs = 7 * DAY) {
  const issued = publisher(
    writableStore(f.storage),
    f.seal(),
    "a",
    "owner",
    action === "revoke" ? { action } : { action, source: "store-a", ttlMs },
    Date.now(),
  );
  return (issued as { token?: string }).token ?? "";
}

const fixtureEnv = {
  FORGE_CLOUD_PROJECT: "a",
  FORGE_CLOUD_ID_PREFIX: "forge",
  FORGE_LOCAL_SOURCE_PROJECTS: "a",
  ADMIN_TOKEN: "admin",
};
async function setup(env: Value = {}) {
  const f = guardFixture({ ...fixtureEnv, ...env });
  expect((await f.send(probe, {})).status).toBe(200);
  return client(f);
}

function client(f: Fixture) {
  const db = writableStore(f.storage);
  let token = grantOf(f);
  const image = () => recovered(db, f.seal());
  const position = () => {
    const { root, head } = image();
    return { epoch: syncEpoch(root), expectedHead: head };
  };
  const headers = (login = token, source = "store-a") => ({
    "X-Forge-Publisher-Source": source,
    ...(login && { authorization: `Bearer ${login}` }),
  });
  let lookups = 0;
  const fetch = (request: Request) =>
    createWorker(undefined, undefined, true).fetch(request, {
      ...f.env,
      PROJECTS: {
        idFromName: (name) => name,
        get: () => {
          lookups++;
          return { fetch: f.fetch };
        },
      },
    });
  const send = async (
    body: unknown,
    sent: Record<string, string> = headers(),
    route = "apply",
  ): Promise<Reply> => {
    const response = await fetch(f.request(route, body, sent));
    expect(response.headers.get("cache-control")).toBe("no-store");
    return { status: response.status, body: (await response.json()) as Value };
  };
  let n = 0;
  const batch = (events: unknown[], extra: Value = {}) => ({
    requestId: `batch-${++n}`,
    ...position(),
    events,
    ...extra,
  });
  return {
    f,
    db,
    image,
    position,
    headers,
    fetch,
    lookups: () => lookups,
    send,
    batch,
    apply: (...events: unknown[]) => send(batch(events)),
    async refuses(body: unknown, expected: object, sent = headers()) {
      const effects = f.observeEffects();
      expect(await send(body, sent)).toMatchObject(expected);
      expect(effects()).toEqual(noWrites);
    },
    rotate() {
      token = grantOf(f, "rotate");
    },
    record: (n: number) => image().load("record", `r${n}`) as Value | undefined,
    host(...values: Value[]) {
      const state = image();
      const events = values.map((value) => {
        const key = `r${String(value.id).slice(5)}`;
        const revision = (state.entries.record.get(key)?.revision ?? 0) + 1;
        return { key, revision, value: { prefix: "forge", ...value } };
      });
      const changes = events.map(({ key, revision, value }) => ({
        key,
        value: { revision, value },
      }));
      append(db, f.seal(), state, [
        { operation: "fixture.put", time: Date.now(), events, changes },
      ]);
      publishV3(state);
      f.restart();
    },
    async checkpoint(minimumBuckets?: number) {
      const turn = () =>
        checkpointV3(
          db,
          f.seal(),
          f.storage,
          undefined,
          () => undefined,
          Project.admitLeaseRequest,
          undefined,
          undefined,
          undefined,
          32,
          minimumBuckets,
        );
      for (let i = 0; i < 12; i++) {
        const { more } = await turn();
        if (!more && image().bucketUsage.length >= (minimumBuckets ?? 1)) break;
      }
      f.restart();
    },
  };
}

test("create, update and delete commit, show in reads, push a change and arm maintenance", async () => {
  const p = await setup();
  using _db = p.f.db;
  const device = await p.f.send("devices", {
    device: "laptop",
    session: "fixture",
    ttlMs: DAY,
  });
  const { token } = (device.body as { value: { token: string } }).value;
  const upgrade = { authorization: `Bearer ${token}`, upgrade: "websocket" };
  expect(
    (await p.f.fetch(p.f.request("sync", undefined, upgrade))).status,
  ).toBe(101);
  const socket = p.f.socketHub.open().at(-1)!;
  const alarms = p.f.alarms.length;
  const created = await p.apply(
    put(1, 1, { dependsOn: ["work-2"], parent: "work-3" }),
    put(2),
    put(3),
  );
  expect(created).toMatchObject({
    status: 200,
    body: { ok: true, value: { applied: 3, head: 1 } },
  });
  expect(p.f.alarms.length).toBeGreaterThan(alarms);
  expect(socket.sent.map((text) => JSON.parse(text) as Value)).toEqual([
    {
      type: "changed",
      epoch: p.position().epoch,
      head: 1,
      issues: ["forge-1", "forge-2", "forge-3"],
    },
  ]);
  expect(
    await p.apply(put(1, 2, { title: "After", labels: ["x"] }), remove(2, 2)),
  ).toMatchObject({ status: 200, body: { value: { applied: 2, head: 2 } } });
  const shown = showV3Issue(p.db, p.image(), { id: "forge-1" }, time, "forge");
  expect(shown).toMatchObject({ title: "After", labels: ["x"], revision: 2 });
  expect(shown).not.toHaveProperty("parent");
  expect(p.image().entries.record.get("r2")).toMatchObject({ deleted: true });
});

const hostedText = {
  body: "Hosted description\r\nअ \u{1f600}",
  kind: "bug",
  expectedFiles: ["src/a.ts"],
  actualFiles: ["src/b.ts"],
  filesAt: "a".repeat(40),
};
test("a put keeps every hosted field that is not synced", async () => {
  const p = await setup();
  using _db = p.f.db;
  const closed = {
    status: "closed",
    withoutReceipt: "Checked by hand",
    closeReason: "Done अ",
  };
  p.host(issue(1, { ...hostedText, ...closed, parent: "work-2" }), issue(2));
  const updatedAt = new Date(time - 5).toISOString();
  expect(
    await p.apply(put(1, 2, { title: "New", status: "closed", updatedAt })),
  ).toMatchObject({ status: 200 });
  expect(p.record(1)).toEqual({
    ...issue(1, { ...hostedText, ...closed }),
    prefix: "forge",
    title: "New",
    updatedAt,
  });
  const inventory = await p.send(undefined, p.headers(), "inventory");
  expect(inventory.body).toMatchObject({
    value: {
      items: [
        {
          key: "r1",
          digest: put(1, 2, { title: "New", status: "closed", updatedAt })
            .digest,
        },
        { key: "r2" },
      ],
    },
  });
});
test("reopening drops hosted close text and closing again records the fixed text", async () => {
  const p = await setup();
  using _db = p.f.db;
  const fixed = "Imported: closed before Forge required close evidence";
  const closeText = () => {
    const { withoutReceipt, closeReason, receipt } = p.record(1)!;
    return { withoutReceipt, closeReason, receipt };
  };
  const none = {
    withoutReceipt: undefined,
    closeReason: undefined,
    receipt: undefined,
  };
  p.host(
    issue(1, { status: "closed", withoutReceipt: "Real", closeReason: "Why" }),
  );
  await p.apply(put(1, 2));
  expect(closeText()).toEqual(none);
  await p.apply(put(1, 3, { status: "closed" }));
  expect(closeText()).toEqual({ ...none, withoutReceipt: fixed });
  p.host(issue(1, { status: "closed", receipt: "receipt-1" }));
  await p.apply(put(1, 5, { status: "closed" }));
  expect(closeText()).toEqual({
    ...none,
    withoutReceipt: "Imported: closed with receipt receipt-1",
  });
});

const good = put(1, 2);
const badEvents: Record<string, unknown[]> = {
  "a body": [{ ...good, value: { ...good.value, body: "sent" } }],
  "close text": [{ ...good, value: { ...good.value, closeReason: "sent" } }],
  "a prefix field": [{ ...good, prefix: "forge" }],
  "a wrong digest": [{ ...good, digest: put(2).digest }],
  "another prefix's digest": [put(1, 2, {}, "other")],
  "another prefix's id": [put(1, 2, { id: "other-1" })],
  "another prefix's link": [put(1, 2, { dependsOn: ["other-5"] })],
  "another prefix's parent": [put(1, 2, { parent: "other-5" })],
  "an empty link number": [put(1, 2, { dependsOn: ["work-"] })],
  "a link to itself": [put(1, 2, { dependsOn: ["work-1"] })],
  "another issue's id": [put(1, 2, { id: "work-2" })],
  "a date that is text": [put(1, 2, { updatedAt: "private words" })],
  "an over-long title": [put(1, 2, { title: "x".repeat(501) })],
  "a repeated key": [good, good],
  "an unknown op": [{ ...good, op: "patch" }],
  "a delete with a value": [{ ...remove(1, 2), value: good.value }],
  "a bad revision": [{ ...good, revision: 1.5 }],
  "a bad key": [{ ...good, key: "r01" }],
  "no events": [],
  "101 events": Array.from({ length: 101 }, (_, i) => put(i + 10)),
};
test("malformed batches are refused without writes", async () => {
  const p = await setup();
  using _db = p.f.db;
  p.host(issue(1, hostedText), issue(5));
  for (const [name, events] of Object.entries(badEvents))
    expect([name, await p.send(p.batch(events))]).toMatchObject([
      name,
      invalid,
    ]);
  for (const extra of [
    { requestId: "" },
    { requestId: "x".repeat(129) },
    { requestId: "has-fct_1" },
    { requestId: "has-FPT_1" },
    { expectedHead: "1" },
    { epoch: 1 },
    { events: {} },
    { prefix: "forge" },
  ])
    await p.refuses(p.batch([good], extra), invalid);
  await p.refuses(p.batch(badEvents["a body"]!), invalid);
  await p.refuses([], invalid);
  expect(p.image().head).toBe(1);
  expect(
    await p.send(p.batch([good], { requestId: "x".repeat(128) })),
  ).toMatchObject({ status: 200 });
});

test("the prefix comes from the project's own setting", async () => {
  const p = await setup({ FORGE_CLOUD_ID_PREFIXES: "a=own,b=forge" });
  using _db = p.f.db;
  await p.refuses(p.batch([put(1)]), invalid);
  expect(await p.apply(put(1, 1, {}, "own"))).toMatchObject({ status: 200 });
  expect(p.record(1)).toMatchObject({ prefix: "own" });
});

test("a retry replays without writes after the head, the description and the login changed", async () => {
  const p = await setup();
  using _db = p.f.db;
  const request = p.batch([put(1), put(2)]);
  const first = await p.send(request);
  expect(first).toMatchObject({ status: 200 });
  p.host(issue(1, { body: "A later description" }));
  p.rotate();
  await p.apply(put(3));
  const replays = async () => {
    const effects = p.f.observeEffects();
    expect(await p.send(request)).toEqual(first);
    expect(effects()).toEqual(noWrites);
  };
  await replays();
  const reused = refused(
    409,
    "INPUT_CONFLICT",
    "Request ID belongs to a different input",
  );
  await p.refuses({ ...request, events: [put(1)] }, reused);
  await p.refuses({ ...request, expectedHead: 3 }, reused);
  await p.checkpoint();
  await p.apply(put(4));
  await replays();
  setSystemTime(time + DAY - 1);
  await p.refuses({ ...request, events: [put(1)] }, reused);
  setSystemTime(time + DAY);
  await p.refuses(
    request,
    refused(409, "INPUT_CONFLICT", REPLAY_ENDED_MESSAGE),
  );
});

test("stale positions and conflicts write nothing", async () => {
  const p = await setup();
  using _db = p.f.db;
  p.host(issue(1), issue(2), issue(3));
  expect((await p.apply(remove(3, 2))).status).toBe(200);
  const { epoch, expectedHead } = p.position();
  for (const moved of [
    { epoch: `${epoch.slice(0, -1)}${epoch.endsWith("0") ? 1 : 0}` },
    { expectedHead: expectedHead - 1 },
    { expectedHead: expectedHead + 1 },
  ])
    await p.refuses(p.batch([put(4)], moved), stale);
  for (const events of [
    [put(1, 1)],
    [put(1, 3)],
    [remove(1, 1)],
    [put(4, 2)],
    [put(3, 3)],
    [remove(3, 3)],
    [remove(4, 1)],
    [put(4, 1, { dependsOn: ["work-9"] })],
    [put(4, 1, { parent: "work-9" })],
    [put(4, 1, { dependsOn: ["work-3"] })],
    [put(4, 1, { parent: "work-2" }), remove(2, 2)],
    [put(5), put(1, 1)],
  ])
    await p.refuses(p.batch(events), conflict);
  expect(p.position().expectedHead).toBe(expectedHead);
});

test("two batches racing from one position commit once", async () => {
  const p = await setup();
  using _db = p.f.db;
  const replies = await Promise.all([
    p.send(p.batch([put(1, 1, { title: "One" })])),
    p.send(p.batch([put(1, 1, { title: "Two" })])),
  ]);
  expect(replies.map(({ status }) => status).sort()).toEqual([200, 409]);
  expect(replies.find(({ status }) => status === 409)).toMatchObject(stale);
  expect(p.image().head).toBe(1);
});

const splitBatch = refused(413, "BATCH_TOO_LARGE");
test("a batch over the bucket limit asks for a split", async () => {
  const p = await setup();
  using _db = p.f.db;
  await p.checkpoint(32);
  const keys = new Map<number, number>();
  for (let n = 1; keys.size < 32; n++) {
    const ordinal = bucketOf("record", `r${n}`, 32);
    if (!keys.has(ordinal)) keys.set(ordinal, n);
  }
  const events = [...keys.values()].map((n) => put(n));
  await p.refuses(p.batch(events.slice(0, 14)), splitBatch);
  expect(await p.apply(...events.slice(0, 12))).toMatchObject({ status: 200 });
  await p.checkpoint();
  expect(p.image().root.coveredHead).toBe(1);
});
test("a batch that only the merge makes too large asks for a split, one issue names itself", async () => {
  const p = await setup();
  using _db = p.f.db;
  const text = (length: number) => ({ body: "अ".repeat(length) });
  p.host(issue(1, text(23_000)));
  p.host(issue(2, text(23_000)));
  await p.refuses(p.batch([put(1, 2), put(2, 2)]), splitBatch);
  expect((await p.apply(put(1, 2))).status).toBe(200);
  expect((await p.apply(put(2, 2))).status).toBe(200);
  await p.checkpoint();
  p.host(issue(3, text(43_570)));
  await p.refuses(
    p.batch([put(3, 2, { labels: ["x".repeat(100)] })]),
    refused(
      413,
      "ISSUE_TOO_LARGE",
      "Issue r3 is too large for one hosted commit",
    ),
  );
  await p.refuses(
    p.batch([{ ...put(4), pad: "x".repeat(256 * 1024) }]),
    splitBatch,
  );
});

test("a full bucket refuses the apply and asks maintenance to grow", async () => {
  const p = await setup();
  using _db = p.f.db;
  for (const n of [1, 2]) p.host(issue(n, { body: "\u0905".repeat(40_000) }));
  const labels = Array.from({ length: 64 }, (_, i) => `${i}`.padEnd(100, "x"));
  const alarms = p.f.alarms.length;
  expect(await p.apply(put(3, 1, { labels }))).toMatchObject({
    status: 503,
    body: {
      error: {
        code: "STORAGE_LIMIT_EXCEEDED",
        observed: { dimension: "bucket" },
      },
    },
  });
  expect(p.f.alarms.length).toBeGreaterThan(alarms);
  expect(p.f.values.has(GROWTH_REQUEST_KEY)).toBe(true);
  expect(p.image().head).toBe(2);
});

test("only the current publisher login and source can apply", async () => {
  const p = await setup();
  using _db = p.f.db;
  const body = p.batch([put(1)]);
  const device = await p.f.send("devices", {
    device: "laptop",
    session: "fixture",
    ttlMs: DAY,
  });
  const { token } = (device.body as { value: { token: string } }).value;
  await p.refuses(body, refused(401, "AUTH_REQUIRED"), p.headers(""));
  for (const login of [token, "admin", "oauth.jwt.token"])
    await p.refuses(body, refused(403, "AUTH_FORBIDDEN"), p.headers(login));
  const other = p.headers(undefined, "store-b");
  await p.refuses(body, refused(403, "AUTH_FORBIDDEN"), other);
  for (const name of ["X-Forge-Owner", "X-Forge-Owner-Expires"])
    await p.refuses(body, refused(403, "AUTH_FORBIDDEN"), {
      ...p.headers(),
      [name]: "1",
    });
  const old = p.headers();
  p.rotate();
  await p.refuses(body, refused(401, "AUTH_INVALID"), old);
  setSystemTime(time + 7 * DAY);
  await p.refuses(body, refused(401, "AUTH_EXPIRED"));
  setSystemTime(time);
  grantOf(p.f, "revoke");
  await p.refuses(body, refused(401, "AUTH_REVOKED"));
});
test("publisher logins stay refused on every other route and method", async () => {
  const p = await setup();
  using _db = p.f.db;
  for (const route of [
    ...ADMIN_ROUTES,
    "command",
    "claim",
    "sync",
    "mcp",
    "apply/more",
    "apply/",
  ]) {
    const request = () => p.f.request(route, {}, p.headers());
    expect((await p.fetch(request())).status, route).toBe(403);
    expect((await p.f.fetch(request())).status, route).toBeOneOf([403, 404]);
  }
  expect((await p.send(undefined)).status).toBe(404);
  expect((await p.send({}, undefined, "inventory")).status).toBe(404);
  expect(p.image().head).toBe(0);
});
test("agent headers never reach the project", async () => {
  const p = await setup();
  using _db = p.f.db;
  let seen: Headers | undefined;
  const response = await createWorker(undefined, undefined, true).fetch(
    p.f.request("apply", {}, { ...p.headers(), "X-Forge-Agent": "forged" }),
    {
      ...p.f.env,
      PROJECTS: {
        idFromName: (name) => name,
        get: () => ({
          fetch: (request) => {
            seen = request.headers;
            return Promise.reject(new Error("object is gone"));
          },
        }),
      },
    },
  );
  expect(seen?.has("X-Forge-Agent")).toBe(false);
  expect(seen?.get("X-Forge-Publisher-Source")).toBe("store-a");
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ error: { retry: "safe" } });
});
test("a revoke while the body is read stops the commit", async () => {
  const p = await setup();
  using _db = p.f.db;
  const text = JSON.stringify(p.batch([put(1)]));
  let revoked = false;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        grantOf(p.f, "revoke");
        revoked = true;
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  const response = await p.f.fetch(
    new Request("https://fixture.example/p/a/apply", {
      method: "POST",
      headers: p.headers(),
      body,
    }),
  );
  expect(revoked).toBe(true);
  expect(await response.json()).toMatchObject({
    error: { code: "AUTH_REVOKED" },
  });
  expect(p.image().head).toBe(0);
});

for (const list of [undefined, "", "b"])
  test(`a project outside the local source list is refused unread, ${list}`, async () => {
    const p = await setup({ FORGE_LOCAL_SOURCE_PROJECTS: list });
    using _db = p.f.db;
    const effects = p.f.observeEffects();
    const request = p.f.request("apply", p.batch([put(1)]), p.headers());
    const reader = request.body!;
    const read = reader.getReader.bind(reader);
    let reads = 0;
    reader.getReader = ((...args: []) => {
      reads++;
      return read(...args);
    }) as typeof reader.getReader;
    const response = await p.f.fetch(request);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: {
        code: "INPUT_CONFLICT",
        message: "This project is not published from a local Forge store",
      },
    });
    expect(reads).toBe(0);
    expect(effects()).toEqual(noWrites);
  });
test("unadmitted, held, stopped and unpromoted projects refuse", async () => {
  const p = await setup();
  using _db = p.f.db;
  const body = p.batch([put(1)]);
  const elsewhere = await p.fetch(
    new Request("https://fixture.example/p/b/apply", {
      method: "POST",
      headers: p.headers(),
      body: JSON.stringify(body),
    }),
  );
  expect(elsewhere.status).toBe(403);
  expect(p.lookups()).toBe(0);
  expect((await p.f.send("hold", { action: "hold" })).status).toBe(200);
  const held = "The project is held for migration";
  await p.refuses(body, refused(409, "INPUT_CONFLICT", held));
  expect((await p.f.send("hold", { action: "release" })).status).toBe(200);
  const image = p.image();
  const { incarnation } = image.root;
  const stopAll = new Date(time).toISOString();
  const control = { version: 1, incarnation, epoch: 1, resumeAllEpoch: 0 };
  image.entries.control.set("global", { value: { ...control, stopAll } });
  const login = p.headers().authorization!.slice("Bearer ".length);
  const seal = p.f.seal();
  const host = { project: "a", source: "store-a", prefix: "forge", now: time };
  expect(() =>
    applyV3(p.db, seal, image, body, {
      ...host,
      authorize: () => authorize(p.db, seal, "a", "store-a", login, time),
    }),
  ).toThrow("The project is stopped");
  expect(p.image().head).toBe(0);
  await p.checkpoint();
  const target = guardFixture(fixtureEnv);
  using _target = target.db;
  const portable = portableOf(p.f);
  for (const page of portable.pages.keys())
    expect(await portableUpload(target, portable)(page)).toMatchObject({
      status: 200,
    });
  const restored = client(target);
  const message = "The restored project is stopped";
  await restored.refuses(
    restored.batch([put(1)]),
    refused(409, "INPUT_CONFLICT", message),
  );
});

test("a checkpoint and a cold recovery give the state the apply left", async () => {
  const p = await setup();
  using _db = p.f.db;
  p.host(issue(1, { ...hostedText, parent: "work-2" }), issue(2));
  await p.apply(put(1, 2, { status: "closed" }), put(5), remove(2, 2));
  const before = p.image();
  const record = p.record(1);
  const expected = digestImageProjection(before);
  await p.checkpoint();
  const after = p.image();
  expect(after.root.coveredHead).toBe(2);
  expect(digestImageProjection(after)).toBe(expected);
  expect(p.record(1)).toEqual(record!);
  for (const field of ["head", "eventWatermark", "recordFloor"] as const)
    expect(after[field]).toBe(before[field]);
  expect((await p.apply(put(5, 2, { title: "Again" }))).status).toBe(200);
});
