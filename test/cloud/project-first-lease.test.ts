import { expect, test } from "bun:test";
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
