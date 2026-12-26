import { expect, test } from "bun:test";
import { writableStore } from "../../cloud/src/store.ts";
import { hasV2Data, PROVISIONED, STAGED } from "../../cloud/src/v3-store.ts";
import { guardFixture } from "./v3-project.fixture.ts";

const owner = {
  "X-Forge-Owner": "device",
  "X-Forge-Owner-Expires": String(Date.now() + 3_600_000),
};
const input = {
  subject: "issue:work-1",
  holder: {
    actor: { kind: "agent", id: "fixture" },
    session: { id: "fixture" },
  },
  generation: 1,
  ttlMs: 60_000,
  requestId: "first",
};

for (const selected of [false, true]) {
  for (const route of ["renew", "release"]) {
    test(`first owner ${route} provisions its refusal with v3 selection ${selected}`, async () => {
      const f = guardFixture();
      f.restart(selected);
      const send = () => f.send(route, input, owner);
      const first = await send();
      expect(first).toMatchObject({
        status: 409,
        body: { error: { code: "LEASE_NOT_HELD" } },
      });
      f.restart(selected);
      expect((await f.send("status")).body).toMatchObject({
        value: { initialized: true },
      });
      expect(await send()).toEqual(first);
      expect(
        (await f.send("claim", { ...input, requestId: "next" }, owner)).status,
      ).toBe(200);
      expect(await send()).toEqual(first);
    }, 30_000);
  }

  test(`a non-owner cannot provision with v3 selection ${selected}`, async () => {
    const f = guardFixture();
    f.restart(selected);
    expect((await f.send("renew", input)).status).toBe(401);
    f.restart(selected);
    expect((await f.send("status")).body).toMatchObject({
      value: { initialized: false },
    });
  }, 30_000);
}

for (const failure of ["marker write", "SQL commit"]) {
  test(`a failed ${failure} leaves the first lease restorable`, async () => {
    const f = guardFixture();
    const put = f.storage.kv.put.bind(f.storage.kv);
    if (failure === "marker write") {
      f.storage.kv.put = (key, value) => {
        if (key === PROVISIONED) throw new Error("marker failed");
        put(key, value);
      };
    } else {
      f.db.exec("PRAGMA foreign_keys = ON");
      f.db.exec("CREATE TEMP TABLE parent(id INTEGER PRIMARY KEY)");
      f.db.exec(
        "CREATE TEMP TABLE child(id REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)",
      );
      const transaction = f.storage.transactionSync.bind(f.storage);
      f.storage.transactionSync = (body) =>
        transaction(() => {
          const result = body();
          if (f.values.has(PROVISIONED))
            f.db.exec("INSERT INTO child VALUES (1)");
          return result;
        });
    }
    f.restart(false);
    expect(await f.send("claim", input, owner)).toMatchObject({ status: 500 });
    expect(f.db.query("SELECT * FROM state_leases").all()).toEqual([]);
    expect(f.db.query("SELECT * FROM domain_cloud_requests").all()).toEqual([]);
    expect(f.values.has(PROVISIONED)).toBe(false);
    const empty = { value: { initialized: false } };
    expect((await f.send("status")).body).toMatchObject(empty);
    f.restart(false);
    expect((await f.send("status")).body).toMatchObject(empty);

    const source = guardFixture();
    source.restart(false);
    expect((await source.send("claim", input, owner)).status).toBe(200);
    const dump = await source.send("dump?cursor=start", undefined, owner);
    expect(dump).toMatchObject({ status: 200, body: { value: { page: 0 } } });
    const { value } = dump.body as { value: unknown };
    expect(await f.send("restore", value, owner)).toMatchObject({
      status: 200,
    });
    expect(f.db.query("SELECT * FROM state_leases").all()).toHaveLength(1);
  }, 30_000);
}

test("an unprovisioned project rejects token writes and remains restorable", async () => {
  const f = guardFixture();
  f.restart(false);
  const authorization = `Bearer fct_${"a".repeat(16)}.${"b".repeat(43)}`;
  expect(await f.send("claim", input, { authorization })).toMatchObject({
    status: 401,
    body: { error: { code: "AUTH_INVALID" } },
  });
  expect(f.values.has(PROVISIONED)).toBe(false);
  expect(
    hasV2Data(
      writableStore(f.storage),
      f.values.get(PROVISIONED),
      f.values.get(STAGED),
    ),
  ).toBe(false);
}, 30_000);

test("only the first owner write stores the marker", async () => {
  const f = guardFixture();
  let writes = 0;
  const put = f.storage.kv.put.bind(f.storage.kv);
  f.storage.kv.put = (key, value) => {
    if (key === PROVISIONED) writes++;
    put(key, value);
  };
  f.restart(false);
  expect((await f.send("claim", input, owner)).status).toBe(200);
  expect(f.values.get(PROVISIONED)).toBe(true);
  expect(writes).toBe(1);
  const next = { ...input, requestId: "next" };
  expect((await f.send("renew", next, owner)).status).toBe(200);
  expect(writes).toBe(1);
}, 30_000);

test("an owner replay repairs a missing marker for a committed receipt", async () => {
  const f = guardFixture();
  f.restart(false);
  const first = await f.send("renew", input, owner);
  expect(first.status).toBe(409);
  f.values.delete(PROVISIONED);
  f.restart(false);
  expect(await f.send("renew", input, owner)).toEqual(first);
  expect(f.values.get(PROVISIONED)).toBe(true);
}, 30_000);
