import { timingSafeEqual } from "node:crypto";
import { test, expect, setDefaultTimeout } from "bun:test";
import {
  guardFixture,
  probe,
  newKey,
  recovered,
  portableOf,
  portableUpload,
} from "./v3-project.fixture.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { authorize, publisher } from "../../cloud/src/v3-publisher.ts";
import * as store from "../../cloud/src/v3-store.ts";
setDefaultTimeout(10000);
if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });
const message =
  "This project is published from its local Forge store. Make changes there.";
const actor = { kind: "agent", id: "fixture" };
const holder = { actor, session: { id: "fixture" } };
const held = { ...holder, leaseGeneration: 1 };
const id = "forge-1";
const create = { title: "Before" };
const claim = { id, ttlSeconds: 60 };
const update = { id, title: "After", expectRevision: 1 };
const note = { text: "Example note", scope: "forge", tags: ["example"] };
const manifest = {
  id: "example.org/hello",
  version: "1.0.0",
  operations: [
    {
      name: "hello.say",
      description: "Say hello",
      inputSchema: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
        additionalProperties: false,
      },
    },
  ],
};
async function setup() {
  const f = guardFixture({
    FORGE_CLOUD_PROJECT: "a",
    FORGE_CLOUD_ID_PREFIX: "forge",
    ADMIN_TOKEN: newKey(),
  });
  expect((await f.send(probe, {})).status).toBe(200);
  const issued = await f.send("devices", {
    device: "laptop",
    session: "fixture",
    ttlMs: 3600000,
  });
  const { token } = (issued.body as { value: { token: string } }).value;
  const owner = {
    "X-Forge-Owner": "laptop",
    "X-Forge-Owner-Expires": String(Date.now() + 7200000),
  };
  let n = 0;
  const run = (
    op: string,
    input: object,
    context: object = { actor },
    route = "command",
  ) =>
    f.send(
      route,
      { op, input, context, requestId: "request-" + ++n },
      route === "mcp" ? owner : { authorization: "Bearer " + token },
    );
  const select = (list: string) => {
    f.env.FORGE_LOCAL_SOURCE_PROJECTS = list;
    f.restart();
  };
  const history = () =>
    f.db
      .query(
        "SELECT MAX(sequence) AS head, COUNT(*) AS rows FROM cloud_v3_commits",
      )
      .get();
  return {
    f,
    run,
    select,
    history,
    owner,
    token,
    deviceId: (issued.body as { value: { id: string } }).value.id,
  };
}
for (const list of [undefined, "", "b"])
  test("edits allowed for " + String(list), async () => {
    const { f, run, select } = await setup();
    using _db = f.db;
    if (list !== undefined) select(list);
    for (const reply of [
      await run("issue.create", create),
      await run("issue.claim", claim, holder),
      await run("issue.update", update, held),
      await run("memory.add", note),
    ])
      expect(reply).toMatchObject({ status: 200 });
  });
const writes: [string, object, object?][] = [
  ["issue.create", create],
  ["issue.update", update, held],
  ["issue.comment", { id, body: "Example" }],
  [
    "issue.link",
    { id, relation: "delivers", url: "https://example.org/1" },
    held,
  ],
  ["issue.close", { id, withoutReceipt: "manual" }, held],
  ["issue.claim", claim, holder],
  ["issue.renew", claim, held],
  ["issue.release", { id }, held],
  ["memory.add", note],
  ["decision.propose", { title: "Example", text: "Example decision" }],
  ["cloud.block-register", manifest],
  [
    "cloud.head-write",
    {
      id,
      expectRevision: 0,
      current: "Done",
      next: "Check",
      evidence: ["example"],
    },
    held,
  ],
  ["issue.create", { title: "" }],
];
const refused = { body: { error: { code: "INPUT_CONFLICT", message } } };
for (const route of ["command", "mcp"])
  for (const [op, input, context] of writes)
    test(route + " refuses " + op + " " + JSON.stringify(input), async () => {
      const { f, run, select, history } = await setup();
      using _db = f.db;
      expect((await run("issue.create", create)).status).toBe(200);
      if (op !== "issue.claim")
        expect((await run("issue.claim", claim, holder, route)).status).toBe(
          200,
        );
      select("b,a");
      const before = history();
      expect(await run(op, input, context, route)).toMatchObject(refused);
      expect(history()).toEqual(before);
    });
for (const list of ["a,a", "bad name"])
  test("malformed " + list, async () => {
    const { f, run, select } = await setup();
    using _db = f.db;
    select(list);
    expect(await run("issue.create", create)).toMatchObject({
      status: 503,
      body: { error: { code: "UNAVAILABLE" } },
    });
  });
for (const action of ["claim", "renew"])
  test("lease " + action, async () => {
    const { f, owner, select, history } = await setup();
    using _db = f.db;
    const lease = { subject: "issue:example-1", holder, ttlMs: 3600000 };
    if (action === "renew")
      expect(
        (
          await f.send(
            probe + "/claim",
            { ...lease, requestId: "first" },
            owner,
          )
        ).status,
      ).toBe(200);
    select("a");
    const before = history();
    expect(
      await f.send(
        probe + "/" + action,
        {
          ...lease,
          requestId: "second",
          ...(action === "renew" ? { generation: 1 } : {}),
        },
        owner,
      ),
    ).toMatchObject(refused);
    expect(history()).toEqual(before);
    if (action === "renew")
      expect(
        (
          await f.send(
            probe + "/release",
            {
              subject: lease.subject,
              holder,
              generation: 1,
              requestId: "release",
            },
            owner,
          )
        ).status,
      ).toBe(200);
  });
test("only an authentic publisher grant permits append", async () => {
  const { f, history } = await setup();
  using _db = f.db;
  const db = writableStore(f.storage),
    seal = f.seal(),
    now = Date.now();
  const issued = publisher(
    db,
    seal,
    "a",
    "admin",
    { action: "create", source: "fixture", ttlMs: 60000 },
    now,
  );
  const grant = authorize(
    db,
    seal,
    "a",
    "fixture",
    (issued as { token: string }).token,
    now,
  );
  const value = {
    id: "work-1",
    title: "Example",
    status: "open",
    labels: [],
    dependsOn: [],
    createdAt: new Date(now).toISOString(),
  };
  const append = (permit: typeof grant) =>
    store.withV3WritePolicy({ localSource: "a", publisher: permit }, () =>
      store.appendV3Frames(
        db,
        seal,
        [
          {
            operation: "fixture.put",
            time: now,
            events: [{ key: "r1", revision: 1, value }],
            changes: [{ key: "r1", value: { revision: 1, value } }],
          },
        ],
        () => recovered(db, seal),
      ),
    );
  const before = history();
  expect(() => append({ ...grant })).toThrow(message);
  expect(history()).toEqual(before);
  append(grant);
  expect(history()).toMatchObject({ head: 1, rows: 1 });
});
test("local source keeps reads, sync, hold, device revocation and maintenance available", async () => {
  const { f, run, select, token, deviceId } = await setup();
  using _db = f.db;
  expect((await run("issue.create", create)).status).toBe(200);
  expect((await run("issue.claim", claim, holder)).status).toBe(200);
  select("a");
  for (const op of [
    "issue.show",
    "issue.list",
    "issue.comments",
    "issue.links",
  ])
    expect(await run(op, op === "issue.list" ? {} : { id })).toMatchObject({
      status: 200,
    });
  const headers = { authorization: "Bearer " + token };
  const read = () => f.send("holder?subject=issue:work-1", undefined, headers);
  expect(await read()).toMatchObject({
    status: 200,
    body: { value: { generation: 1 } },
  });
  expect(
    (
      await f.fetch(
        f.request("sync", undefined, { ...headers, upgrade: "websocket" }),
      )
    ).status,
  ).toBe(101);
  expect((await f.send("status")).status).toBe(200);
  expect((await f.send("hold", { action: "hold" })).status).toBe(200);
  expect(await f.send("hold")).toMatchObject({
    status: 200,
    body: { value: { state: "held" } },
  });
  expect((await f.send("hold", { action: "release" })).status).toBe(200);
  expect(
    (
      await f.send("devices", {
        device: "other",
        session: "other",
        ttlMs: 60000,
      })
    ).status,
  ).toBe(200);
  expect(await f.send("revoke", { id: deviceId })).toMatchObject({
    status: 200,
  });
  expect(
    recovered(writableStore(f.storage), f.seal()).load("lease", "issue:work-1"),
  ).toHaveProperty("releasedAt");
  await f.alarm();
});
test("checkpoint, export and guarded restore preserve the activation fence", async () => {
  const { f, run, select, owner } = await setup();
  using _db = f.db;
  expect((await run("issue.create", create)).status).toBe(200);
  select("a");
  expect((await f.send(probe + "/checkpoint", {})).status).toBe(200);
  expect(
    (
      await f.fetch(
        new Request("https://fixture.example/p/a/export", { method: "POST" }),
      )
    ).status,
  ).toBe(200);
  const target = guardFixture({
    FORGE_CLOUD_PROJECT: "a",
    FORGE_CLOUD_ID_PREFIX: "forge",
    FORGE_LOCAL_SOURCE_PROJECTS: "a",
  });
  using _target = target.db;
  const data = portableOf(f);
  const upload = portableUpload(target, data);
  for (const page of data.pages.keys())
    expect(await upload(page)).toMatchObject({ status: 200 });
  expect(
    await target.send(
      probe + "/command",
      {
        op: "issue.create",
        requestId: "stopped",
        input: create,
        context: { actor },
      },
      owner,
    ),
  ).toMatchObject({
    body: { error: { message: "The restored project is stopped" } },
  });
});
