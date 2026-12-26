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

test("a failed provisioning write rolls back the first refusal receipt", async () => {
  const f = guardFixture();
  Object.assign(f.storage, {
    kv: {
      put() {
        throw new Error("provisioning failed");
      },
    },
  });
  f.restart(false);
  expect((await f.send("renew", input, owner)).status).toBe(500);
  expect(f.db.query("SELECT * FROM domain_cloud_requests").all()).toEqual([]);
  expect((await f.send("status")).body).toMatchObject({
    value: { initialized: false },
  });
}, 30_000);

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

for (const kv of [false, true]) {
  test(`only the first owner write stores the marker with kv ${kv}`, async () => {
    const f = guardFixture();
    let writes = 0;
    const put = (key: string, value: unknown) => {
      if (key === PROVISIONED) writes++;
      f.values.set(key, value);
    };
    if (kv) Object.assign(f.storage, { kv: { put } });
    else
      f.storage.put = (key, value) => {
        put(key, value);
        return Promise.resolve();
      };
    f.restart(false);
    expect((await f.send("claim", input, owner)).status).toBe(200);
    expect(f.values.get(PROVISIONED)).toBe(true);
    expect(writes).toBe(1);
    const next = { ...input, requestId: "next" };
    expect((await f.send("renew", next, owner)).status).toBe(200);
    expect(writes).toBe(1);
  }, 30_000);
}

test("a rejected marker put leaves provisioning unset until the same request is sent again", async () => {
  const f = guardFixture();
  const put = f.storage.put.bind(f.storage);
  let broken = true;
  f.storage.put = (key, value) =>
    key === PROVISIONED && broken
      ? Promise.reject(new Error("provisioning failed"))
      : put(key, value);
  f.restart(false);
  expect((await f.send("claim", input, owner)).status).toBe(500);
  expect(f.values.has(PROVISIONED)).toBe(false);
  expect((await f.send("status")).body).toMatchObject({
    value: { initialized: false },
  });
  broken = false;
  expect((await f.send("claim", input, owner)).status).toBe(200);
  expect(f.values.get(PROVISIONED)).toBe(true);
}, 30_000);

test("a rollback after the marker write leaves the project uninitialized", async () => {
  const f = guardFixture();
  const transaction = f.storage.transactionSync.bind(f.storage);
  Object.assign(f.storage, {
    kv: { put: (key: string, value: unknown) => f.values.set(key, value) },
  });
  f.storage.transactionSync = (body) =>
    transaction(() => {
      const result = body();
      if (f.values.delete(PROVISIONED)) throw new Error("commit failed");
      return result;
    });
  f.restart(false);
  expect((await f.send("claim", input, owner)).status).toBe(500);
  expect(f.values.has(PROVISIONED)).toBe(false);
  expect((await f.send("status")).body).toMatchObject({
    value: { initialized: false },
  });
}, 30_000);

test("storage without kv writes no marker when the first receipt rolls back", async () => {
  const f = guardFixture();
  const transaction = f.storage.transactionSync.bind(f.storage);
  let rolledBack = 0;
  f.storage.transactionSync = (body) =>
    transaction(() => {
      const result = body();
      const receipts = f.db
        .query("SELECT 1 FROM sqlite_master WHERE name='domain_cloud_requests'")
        .get()
        ? f.db.query("SELECT 1 FROM domain_cloud_requests").all()
        : [];
      if (receipts.length > 0) {
        rolledBack++;
        throw new Error("commit failed");
      }
      return result;
    });
  f.restart(false);
  expect((await f.send("claim", input, owner)).status).toBe(500);
  expect(rolledBack).toBeGreaterThan(0);
  expect(f.values.has(PROVISIONED)).toBe(false);
  expect((await f.send("status")).body).toMatchObject({
    value: { initialized: false },
  });
}, 30_000);
