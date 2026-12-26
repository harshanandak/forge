import { timingSafeEqual } from "node:crypto";
import { expect, test, setDefaultTimeout } from "bun:test";
import { guardFixture, newKey, probe } from "./v3-project.fixture.ts";
if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });
setDefaultTimeout(30000);
test("v3 lane.control reads the same authority across devices and restarts", async () => {
  const f = guardFixture({
    FORGE_CLOUD_PROJECT: "a",
    FORGE_CLOUD_ID_PREFIX: "forge",
    ADMIN_TOKEN: newKey(),
  });
  using _db = f.db;
  expect((await f.send(probe, {})).status).toBe(200);
  async function client(name: string) {
    const device = await f.send("devices", {
      device: name,
      session: "fixture",
      ttlMs: 3600000,
    });
    expect(device.status).toBe(200);
    const { token } = (device.body as { value: { token: string } }).value;
    return async (input: object, extra: object = {}) => {
      const reply = await f.sendText(
        "command",
        {
          op: "lane.control",
          input,
          requestId: "req",
          context: {
            actor: { kind: "agent", id: "fixture" },
            session: { id: "fixture" },
          },
          ...extra,
        },
        { authorization: "Bearer " + token },
      );
      return JSON.parse(reply.text) as {
        ok: boolean;
        result?: { incarnation: string };
        error?: { code: string };
      };
    };
  }
  const first = await client("laptop");
  const second = await client("desktop");
  const initial = await first({});
  expect(initial).toMatchObject({
    ok: true,
    result: { epoch: 0, stopped: false },
  });
  expect(initial.result?.incarnation).toBeString();
  expect(await first({})).toEqual(initial);
  f.restart();
  expect(await second({ id: "work-1" })).toEqual(initial);
  expect(await second({ id: "forge-1" })).toEqual(initial);
  expect((await second({ all: true })).error?.code).toBe("INPUT_INVALID");
  expect((await second({ id: "other-1" })).error?.code).toBe("INPUT_INVALID");
  expect(
    (await second({}, { snapshotRev: `sha256:${"a".repeat(64)}` })).error?.code,
  ).toBe("INPUT_INVALID");
  expect(
    (await second({}, { context: { device: { id: "laptop" } } })).error?.code,
  ).toBe("AUTH_DEVICE_MISMATCH");
});
