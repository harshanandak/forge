import { timingSafeEqual } from "node:crypto";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { isV3Held, setV3Hold } from "../../cloud/src/v3-hold.ts";
import { sealOf } from "../../cloud/src/v3-seal.ts";
import { createWorker } from "../../cloud/src/worker.ts";
import { guardFixture, newKey, noWrites, probe } from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const timeout = 30_000;
const time = Date.parse("2026-12-15T03:00:00.000Z");
const env = { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" };
const actor = { kind: "agent", id: "fixture" };
const owner = {
  "X-Forge-Owner": "laptop",
  "X-Forge-Owner-Expires": String(time + 7_200_000),
};
const subject = "issue:hold-1";
const holder = {
  actor,
  session: { id: "lease-session" },
};

beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

type Fixture = ReturnType<typeof guardFixture>;
type Reply = Awaited<ReturnType<Fixture["send"]>>;

const value = <T>(reply: Reply): T => (reply.body as { value: T }).value;
const errorOf = (reply: Reply) =>
  (reply.body as { error: { code: string; message: string } }).error;

async function provision(f: Fixture) {
  expect((await f.send(probe, {})).status).toBe(200);
}

async function command(f: Fixture, requestId: string, title = "Held write") {
  return f.send(
    `${probe}/command`,
    {
      op: "issue.create",
      requestId,
      input: { title },
      context: { actor },
    },
    owner,
  );
}

async function claim(f: Fixture) {
  const reply = await f.send(
    `${probe}/claim`,
    { requestId: "hold-claim", subject, holder, ttlMs: 3_600_000 },
    owner,
  );
  expect(reply.status).toBe(200);
}

async function releaseLease(f: Fixture) {
  return f.send(
    `${probe}/release`,
    { requestId: "hold-release", subject, holder, generation: 1 },
    owner,
  );
}

async function hold(f: Fixture, action: "hold" | "release") {
  const reply = await f.send("hold", { action });
  expect(reply.status).toBe(200);
  return value<{ held: boolean }>(reply).held;
}

async function checkpoint(f: Fixture) {
  for (let i = 0; i < 8; i++) {
    const reply = await f.send(`${probe}/checkpoint`, {});
    expect(reply.status).toBe(200);
    if (!value<{ more: boolean }>(reply).more) break;
  }
}

async function exportBackup(f: Fixture) {
  const response = await f.fetch(
    new Request("https://fixture.example/p/a/export", { method: "POST" }),
  );
  expect(response.status).toBe(200);
  return (await response.json()) as { ok: boolean; value: unknown };
}

test(
  "a hold refuses an ordinary write without writing and still allows lease release",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    await provision(f);
    await claim(f);
    expect(await hold(f, "hold")).toBe(true);
    const effects = f.observeEffects();
    const refused = await command(f, "held-create");
    expect(refused.status).toBe(409);
    expect(errorOf(refused)).toMatchObject({
      code: "INPUT_CONFLICT",
      message: "The project is held for migration",
    });
    expect(effects()).toEqual(noWrites);
    expect((await f.send("status")).status).toBe(200);
    expect((await f.send(`${probe}/checkpoint`, {})).status).toBe(200);
    expect((await releaseLease(f)).status).toBe(200);
    const stillRefused = await command(f, "held-create-after-release");
    expect(stillRefused.status).toBe(409);
    expect(errorOf(stillRefused).code).toBe("INPUT_CONFLICT");
  },
  timeout,
);

test(
  "release restores writes and both hold actions are idempotent",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    await provision(f);
    expect(await hold(f, "release")).toBe(false);
    expect(await hold(f, "release")).toBe(false);
    expect(await hold(f, "hold")).toBe(true);
    expect(await hold(f, "hold")).toBe(true);
    expect(await hold(f, "release")).toBe(false);
    expect(await hold(f, "release")).toBe(false);
    expect((await command(f, "restored-create")).status).toBe(200);
    for (const body of [
      {},
      { action: "stop" },
      { action: "hold", extra: true },
    ]) {
      const refused = await f.send("hold", body);
      expect(refused.status).toBe(400);
      expect(errorOf(refused).code).toBe("INPUT_INVALID");
    }
  },
  timeout,
);

test(
  "token revocation keeps working while the project is held",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    await provision(f);
    const issued = await f.send("devices", {
      device: "laptop",
      session: "lease-session",
      agent: "agent-a",
      harness: "test",
      ttlMs: 3_600_000,
    });
    expect(issued.status).toBe(200);
    const token = value<{ id: string }>(issued);
    await claim(f);
    expect(await hold(f, "hold")).toBe(true);
    const revoked = await f.send("revoke", { id: token.id });
    expect(revoked.status).toBe(200);
  },
  timeout,
);

test(
  "export bytes and digest are identical before and after a hold",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    await provision(f);
    expect((await command(f, "export-create")).status).toBe(200);
    await checkpoint(f);
    const before = await exportBackup(f);
    const headBefore = f.db
      .query<{ head: number }, []>(
        "SELECT COALESCE(MAX(sequence), 0) AS head FROM cloud_v3_commits",
      )
      .get()!.head;
    expect(await hold(f, "hold")).toBe(true);
    const after = await exportBackup(f);
    const headAfter = f.db
      .query<{ head: number }, []>(
        "SELECT COALESCE(MAX(sequence), 0) AS head FROM cloud_v3_commits",
      )
      .get()!.head;
    expect(JSON.stringify(after)).toBe(JSON.stringify(before));
    expect(headAfter).toBe(headBefore);
  },
  timeout,
);

test(
  "the worker refuses a device token on the hold route and admits the admin token",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    await provision(f);
    let calls = 0;
    const forward = (request: Request) => {
      calls += 1;
      return f.fetch(request);
    };
    const worker = createWorker();
    const bindings = {
      ADMIN_TOKEN: "fixture-admin",
      FORGE_CLOUD_PROJECT: "a",
      PROJECTS: {
        idFromName: (name: string) => name,
        get: () => ({ fetch: forward }),
      },
    };
    const device = `fct_${"0".repeat(16)}.${"A".repeat(43)}`;
    const refused = await worker.fetch(
      new Request("https://fixture.example/p/a/hold", {
        method: "POST",
        headers: { authorization: `Bearer ${device}` },
        body: JSON.stringify({ action: "hold" }),
      }),
      bindings,
    );
    expect(refused.status).toBe(401);
    expect(calls).toBe(0);
    const admitted = await worker.fetch(
      new Request("https://fixture.example/p/a/hold", {
        method: "POST",
        headers: { authorization: "Bearer fixture-admin" },
        body: JSON.stringify({ action: "hold" }),
      }),
      bindings,
    );
    expect(admitted.status).toBe(200);
    expect(calls).toBe(1);
  },
  timeout,
);

test.each([
  ["tampered", "UPDATE cloud_v3_hold SET mac='tampered' WHERE id=1"],
  ["missing", "DELETE FROM cloud_v3_hold WHERE id=1"],
])(
  "a %s hold row fails closed without writes",
  async (_name, damage) => {
    const f = guardFixture(env);
    using _db = f.db;
    await provision(f);
    expect(await hold(f, "hold")).toBe(true);
    f.db.run(damage);
    const effects = f.observeEffects();
    const refused = await command(f, "tampered-create");
    expect(refused.status).toBe(503);
    expect(errorOf(refused).code).toBe("UNAVAILABLE");
    expect(effects()).toEqual(noWrites);
    const release = await f.send("hold", { action: "release" });
    expect(release.status).toBe(503);
    expect(errorOf(release).code).toBe("UNAVAILABLE");
  },
  timeout,
);

test(
  "a hold row signed by the previous seal key verifies and re-signs",
  () => {
    const f = guardFixture(env);
    using _db = f.db;
    const db = writableStore(f.storage);
    const scope = { toString: () => "rotated" };
    const first = newKey();
    const second = newKey();
    const code = (run: () => void) => {
      try {
        run();
      } catch (error) {
        return error instanceof ForgeFailure ? error.error.code : "other";
      }
      return "ok";
    };
    const onlyFirst = { V3_SEAL_KEY: first };
    const onlySecond = { V3_SEAL_KEY: second };
    const rotated = { V3_SEAL_KEY: second, V3_SEAL_KEY_PREVIOUS: first };
    setV3Hold(db, sealOf(onlyFirst, scope), true);
    expect(code(() => void isV3Held(db, sealOf(onlySecond, scope)))).toBe(
      "UNAVAILABLE",
    );
    expect(code(() => void setV3Hold(db, sealOf(rotated, scope), true))).toBe(
      "ok",
    );
    expect(
      code(() => void setV3Hold(db, sealOf(onlySecond, scope), true)),
    ).toBe("ok");
    expect(isV3Held(db, sealOf(onlySecond, scope))).toBe(true);
  },
  timeout,
);
