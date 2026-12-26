import { timingSafeEqual } from "node:crypto";
import { expect, test, setDefaultTimeout } from "bun:test";
import { commandV3 } from "../../cloud/src/v3-commands.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import {
  guardFixture,
  newKey,
  probe,
  noWrites,
  recovered,
} from "./v3-project.fixture.ts";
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
test.each([
  [
    "lane.stop",
    false,
    "Nothing was stopped. An administrator can revoke a device token to block further requests with it.",
  ],
  [
    "lane.stop",
    true,
    "Nothing was stopped. An administrator can revoke a device token to block further requests with it.",
  ],
  ["lane.dispatch", false, "Nothing was dispatched."],
  ["lane.resume", false, "Nothing was resumed."],
] as const)(
  "v3 refuses %s (dry run %j) without changing history",
  async (op, dryRun, outcome) => {
    const f = guardFixture({
      FORGE_CLOUD_PROJECT: "a",
      FORGE_CLOUD_ID_PREFIX: "forge",
      ADMIN_TOKEN: newKey(),
    });
    using _db = f.db;
    expect((await f.send(probe, {})).status).toBe(200);
    const db = writableStore(f.storage);
    const image = recovered(db, f.seal());
    const head = image.head;
    const call = {
      op,
      dryRun,
      requestId: "req",
      input:
        op === "lane.dispatch"
          ? { id: "work-1", dispatchId: "d", incarnation: "initial", epoch: 0 }
          : { all: true },
      context: {
        actor: { kind: "agent", id: "fixture" },
        session: { id: "fixture" },
      },
    };
    expect(
      (await f.send("command", call, { authorization: "Bearer invalid" })).body,
    ).toMatchObject({
      error: {
        code: "AUTH_FORBIDDEN",
        message: "Commands need a device token",
      },
    });
    const effects = f.observeEffects();
    for (const readOnly of [true, false]) {
      try {
        commandV3(db, f.seal(), image, JSON.stringify(call), {
          project: "a",
          device: "laptop",
          session: "fixture",
          principal: ["token", "token-id", "laptop"],
          prefix: "forge",
          expiresAt: 3600000,
          now: 1,
          readOnly,
        });
        throw new Error("Expected a refusal");
      } catch (error) {
        if (!(error instanceof ForgeFailure)) throw error;
        expect(error.error).toMatchObject(
          readOnly
            ? { code: "AUTH_FORBIDDEN", message: "Viewer role is read-only" }
            : {
                code: "INPUT_INVALID",
                message:
                  op +
                  " is not supported yet on this connected project. " +
                  outcome,
              },
        );
      }
    }
    expect(image.head).toBe(head);
    expect(effects()).toEqual(noWrites);
  },
);
