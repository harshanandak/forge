import { timingSafeEqual } from "node:crypto";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { writableStore } from "../../cloud/src/store.ts";
import { readV3Value } from "../../cloud/src/v3-store.ts";
import { sealedAuthorityValid } from "../../cloud/src/v3-authority.ts";
import { canonicalJson } from "../../src/core/config/pointer.ts";
import { signRow } from "../../cloud/src/v3-seal.ts";
import {
  guardFixture,
  noWrites,
  probe,
  recovered,
} from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const timeout = 30_000;
const time = Date.parse("2026-11-20T12:00:00.000Z");
const ttlMs = 3_600_000;
const leaseMs = 60_000;
const expiry = time + 2 * ttlMs;
const env = { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" };
const actor = { kind: "agent", id: "fixture" };
const session = { id: "fixture" };
const holder = { actor, session };
const subject = "issue:work-1";
const renewedAt = time + 20_000;
const renewed = new Date(renewedAt + 90_000).toISOString();

beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

type Fixture = ReturnType<typeof guardFixture>;
type Json = Record<string, unknown>;
const headers = (owner = "laptop", expiresAt = expiry) => ({
  "X-Forge-Owner": owner,
  "X-Forge-Owner-Expires": String(expiresAt),
});
const send = (f: Fixture, body: object, owner = "laptop") =>
  f.send(`${probe}/command`, body, headers(owner));

async function provision(f: Fixture) {
  expect(await f.send(probe, {})).toMatchObject({ status: 200 });
}

async function createAndClaim(f: Fixture) {
  await provision(f);
  expect(
    await send(f, {
      op: "issue.create",
      requestId: "create",
      input: { title: "Before" },
      context: { actor },
    }),
  ).toMatchObject({ status: 200 });
  expect(
    await send(f, {
      op: "issue.claim",
      requestId: "claim",
      input: { id: "forge-1", ttlSeconds: 60 },
      context: holder,
    }),
  ).toMatchObject({ status: 200 });
}

const renewBody = (
  requestId: string,
  input: object,
  generation = 1,
  contextHolder: object = holder,
) => ({
  op: "issue.renew",
  requestId,
  input,
  context: { ...contextHolder, leaseGeneration: generation },
});

const releaseBody = (requestId: string, input: object, generation = 1) => ({
  op: "issue.release",
  requestId,
  input,
  context: { ...holder, leaseGeneration: generation },
});

function leaseOf(f: Fixture) {
  const db = writableStore(f.storage);
  return readV3Value(db, recovered(db, f.seal()), "lease", subject);
}

function outcomeKeys(f: Fixture) {
  const db = writableStore(f.storage);
  return new Set(recovered(db, f.seal()).entries.outcome.keys());
}

async function sealedSlotOf(f: Fixture, body: object) {
  const before = outcomeKeys(f);
  expect((await send(f, body)).status).toBe(200);
  const db = writableStore(f.storage);
  const image = recovered(db, f.seal());
  const [key] = [...image.entries.outcome.keys()].filter((k) => !before.has(k));
  const value = structuredClone(
    readV3Value(db, image, "outcome", key!),
  ) as Json;
  return { key: key!, value };
}

test(
  "a sealed typed renew or release slot must carry the result its lease state implies",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    await createAndClaim(f);
    setSystemTime(time + 31_000);
    const renew = await sealedSlotOf(
      f,
      renewBody("renew-1", { id: "forge-1", ttlSeconds: 60 }),
    );
    const release = await sealedSlotOf(
      f,
      releaseBody("release-1", { id: "forge-1" }),
    );
    const outcome = (slot: { value: Json }) => slot.value.outcome as Json;
    expect(sealedAuthorityValid("outcome", renew.key, renew.value)).toBe(true);
    expect(sealedAuthorityValid("outcome", release.key, release.value)).toBe(
      true,
    );
    const grant = outcome(renew).result;
    const ref = outcome(release).result;
    outcome(renew).result = ref;
    outcome(release).result = grant;
    expect(sealedAuthorityValid("outcome", renew.key, renew.value)).toBe(false);
    expect(sealedAuthorityValid("outcome", release.key, release.value)).toBe(
      false,
    );
  },
  timeout,
);

test(
  "v3 typed renew returns the same envelope as v2 for success",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    await createAndClaim(f);
    setSystemTime(renewedAt);
    const reply = await send(
      f,
      renewBody("renew-1", { id: "forge-1", ttlSeconds: 90 }),
    );
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({
      ok: true,
      op: "issue.renew",
      result: { id: "forge-1", generation: 1, expiresAt: renewed },
    });
    expect(leaseOf(f)?.expiresAt).toBe(renewed);
  },
  timeout,
);

test(
  "v3 typed release returns the same envelope as v2 for success",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    await createAndClaim(f);
    const reply = await send(f, releaseBody("release-1", { id: "forge-1" }));
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({
      ok: true,
      op: "issue.release",
      result: { id: "forge-1" },
    });
  },
  timeout,
);

test(
  "v3 typed renew records not held, foreign holder, generation mismatch, unknown id and expired lease with v2 envelopes",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    await createAndClaim(f);
    const notHeld = await send(
      f,
      renewBody("renew-missing", { id: "forge-9" }),
    );
    expect(notHeld).toMatchObject({ status: 404 });
    expect((notHeld.body as Json).error).toMatchObject({ code: "NOT_FOUND" });
    const foreign = await send(
      f,
      renewBody("renew-foreign", { id: "forge-1" }),
      "tablet",
    );
    expect(foreign).toMatchObject({ status: 409 });
    expect((foreign.body as Json).error).toMatchObject({
      code: "LEASE_NOT_HELD",
    });
    const stale = await send(f, renewBody("renew-stale", { id: "forge-1" }, 2));
    expect(stale).toMatchObject({ status: 409 });
    expect((stale.body as Json).error).toMatchObject({ code: "LEASE_STALE" });
    setSystemTime(time + leaseMs);
    const expired = await send(
      f,
      renewBody("renew-expired", { id: "forge-1" }),
    );
    expect(expired).toMatchObject({ status: 409 });
    expect((expired.body as Json).error).toMatchObject({
      code: "LEASE_EXPIRED",
    });
  },
  timeout,
);

test(
  "v3 typed release records not held, foreign holder, generation mismatch, unknown id and expired lease with v2 envelopes",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    await createAndClaim(f);
    const release = (
      requestId: string,
      input: object,
      generation = 1,
      owner = "laptop",
    ) => send(f, releaseBody(requestId, input, generation), owner);
    expect(await release("rel-missing", { id: "forge-9" })).toMatchObject({
      status: 404,
    });
    expect(
      await release("rel-foreign", { id: "forge-1" }, 1, "tablet"),
    ).toMatchObject({ status: 409 });
    expect(await release("rel-stale", { id: "forge-1" }, 2)).toMatchObject({
      status: 409,
    });
    setSystemTime(time + leaseMs);
    expect(await release("rel-expired", { id: "forge-1" })).toMatchObject({
      status: 409,
    });
  },
  timeout,
);

test(
  "v3 typed renew and release replay the stored outcome and refuse a changed input",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    await createAndClaim(f);
    setSystemTime(time + 31_000);
    const renew = renewBody("renew-replay", { id: "forge-1", ttlSeconds: 60 });
    const first = await send(f, renew);
    expect(first.status).toBe(200);
    const effects = f.observeEffects();
    expect(await send(f, renew)).toEqual(first);
    expect(effects()).toEqual(noWrites);
    const changed = await send(
      f,
      renewBody("renew-replay", { id: "forge-1", ttlSeconds: 30 }),
    );
    expect(changed.status).toBe(409);
    expect((changed.body as Json).error).toMatchObject({
      code: "INPUT_CONFLICT",
    });
    const release = releaseBody("release-replay", { id: "forge-1" });
    const released = await send(f, release);
    expect(released.status).toBe(200);
    const held = f.observeEffects();
    expect(await send(f, release)).toEqual(released);
    expect(held()).toEqual(noWrites);
  },
  timeout,
);

test(
  "v3 typed renew and release frames survive a cold restart and a checkpoint restore",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    await createAndClaim(f);
    setSystemTime(renewedAt);
    expect(
      await send(f, renewBody("renew-cold", { id: "forge-1", ttlSeconds: 90 })),
    ).toMatchObject({ status: 200 });
    f.restart();
    expect(leaseOf(f)?.expiresAt).toBe(renewed);
    expect(
      await send(f, renewBody("renew-cold", { id: "forge-1", ttlSeconds: 90 })),
    ).toMatchObject({ status: 200 });
    expect(
      await send(f, releaseBody("release-cold", { id: "forge-1" })),
    ).toMatchObject({ status: 200 });
    for (let more = true; more;) {
      const reply = await f.send(`${probe}/checkpoint`, {});
      expect(reply.status).toBe(200);
      more = (reply.body as { value: { more: boolean } }).value.more;
    }
    f.restart();
    expect(leaseOf(f)?.releasedAt).toBeDefined();
    expect(
      await send(f, releaseBody("release-cold", { id: "forge-1" })),
    ).toMatchObject({ status: 200 });
  },
  timeout,
);

test(
  "a lease taken by typed claim is renewable and releasable by typed renew and release after restart",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    await createAndClaim(f);
    setSystemTime(renewedAt);
    expect(
      await send(f, renewBody("renew-mix", { id: "forge-1", ttlSeconds: 90 })),
    ).toMatchObject({ status: 200 });
    f.restart();
    expect(leaseOf(f)?.expiresAt).toBe(renewed);
    expect(
      await send(f, releaseBody("release-mix", { id: "forge-1" })),
    ).toMatchObject({ status: 200 });
    f.restart();
    expect(leaseOf(f)?.releasedAt).toBeDefined();
  },
  timeout,
);

test(
  "a tampered typed renew frame is unavailable after restart",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    await createAndClaim(f);
    setSystemTime(time + 31_000);
    expect(
      await send(
        f,
        renewBody("renew-tamper", { id: "forge-1", ttlSeconds: 60 }),
      ),
    ).toMatchObject({ status: 200 });
    const stored = f.db
      .query<{ sequence: number; body: string }, []>(
        "SELECT sequence, body FROM cloud_v3_commits ORDER BY sequence",
      )
      .all();
    const sequence = stored.at(-1)!.sequence;
    const frame = JSON.parse(stored.at(-1)!.body) as Json;
    (frame.lease as Json).expiresAt = new Date(time + 61_000).toISOString();
    const body = canonicalJson(frame);
    const rootBody = f.db
      .query<{ body: string }, []>("SELECT body FROM cloud_v3_root")
      .get()!.body;
    const incarnation = (JSON.parse(rootBody) as { incarnation: string })
      .incarnation;
    f.db.run("UPDATE cloud_v3_commits SET body=?, mac=? WHERE sequence=?", [
      body,
      signRow(f.seal(), incarnation, sequence, body),
      sequence,
    ]);
    f.restart();
    const effects = f.observeEffects();
    expect(
      await send(
        f,
        renewBody("renew-tamper", { id: "forge-1", ttlSeconds: 60 }),
      ),
    ).toMatchObject({ status: 503 });
    expect(effects()).toEqual(noWrites);
  },
  timeout,
);

test(
  "a tampered typed release frame is unavailable after restart",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    await createAndClaim(f);
    expect(
      await send(f, releaseBody("release-tamper", { id: "forge-1" })),
    ).toMatchObject({ status: 200 });
    const stored = f.db
      .query<{ sequence: number; body: string }, []>(
        "SELECT sequence, body FROM cloud_v3_commits ORDER BY sequence",
      )
      .all();
    const sequence = stored.at(-1)!.sequence;
    const frame = JSON.parse(stored.at(-1)!.body) as Json;
    ((frame.outcome as Json).result as Json).id = "forge-2";
    const body = canonicalJson(frame);
    const rootBody = f.db
      .query<{ body: string }, []>("SELECT body FROM cloud_v3_root")
      .get()!.body;
    const incarnation = (JSON.parse(rootBody) as { incarnation: string })
      .incarnation;
    f.db.run("UPDATE cloud_v3_commits SET body=?, mac=? WHERE sequence=?", [
      body,
      signRow(f.seal(), incarnation, sequence, body),
      sequence,
    ]);
    f.restart();
    expect(
      await send(f, releaseBody("release-tamper", { id: "forge-1" })),
    ).toMatchObject({ status: 503 });
  },
  timeout,
);

test(
  "a re-signed typed release frame for a subject outside the issue namespace is unavailable after restart",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    await createAndClaim(f);
    const other = "other:work-1";
    expect(
      await f.send(
        `${probe}/claim`,
        { requestId: "raw-other", subject: other, holder, ttlMs: leaseMs },
        headers(),
      ),
    ).toMatchObject({ status: 200 });
    expect(
      await send(f, releaseBody("release-other", { id: "forge-1" })),
    ).toMatchObject({ status: 200 });
    const stored = f.db
      .query<{ sequence: number; body: string }, []>(
        "SELECT sequence, body FROM cloud_v3_commits ORDER BY sequence",
      )
      .all();
    const sequence = stored.at(-1)!.sequence;
    const frame = JSON.parse(stored.at(-1)!.body) as Json;
    (frame.events as Json[])[0]!.subject = other;
    (frame.lease as Json).subject = other;
    const body = canonicalJson(frame);
    const rootBody = f.db
      .query<{ body: string }, []>("SELECT body FROM cloud_v3_root")
      .get()!.body;
    const incarnation = (JSON.parse(rootBody) as { incarnation: string })
      .incarnation;
    f.db.run("UPDATE cloud_v3_commits SET body=?, mac=? WHERE sequence=?", [
      body,
      signRow(f.seal(), incarnation, sequence, body),
      sequence,
    ]);
    f.restart();
    expect(
      await send(f, releaseBody("release-other", { id: "forge-1" })),
    ).toMatchObject({ status: 503 });
  },
  timeout,
);

test(
  "a raw claim is renewable and releasable by typed renew and release after restart",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    await provision(f);
    expect(
      await send(f, {
        op: "issue.create",
        requestId: "create",
        input: { title: "Before" },
        context: { actor },
      }),
    ).toMatchObject({ status: 200 });
    expect(
      await f.send(
        `${probe}/claim`,
        {
          requestId: "raw-claim",
          subject,
          holder: { actor, session: { id: "fixture" } },
          ttlMs: leaseMs,
        },
        headers(),
      ),
    ).toMatchObject({ status: 200 });
    setSystemTime(renewedAt);
    expect(
      await send(f, renewBody("renew-raw", { id: "forge-1", ttlSeconds: 90 })),
    ).toMatchObject({ status: 200 });
    f.restart();
    expect(leaseOf(f)?.generation).toBe(1);
    expect(leaseOf(f)?.expiresAt).toBe(renewed);
    expect(
      await send(f, releaseBody("release-raw", { id: "forge-1" })),
    ).toMatchObject({ status: 200 });
    f.restart();
    expect(leaseOf(f)?.releasedAt).toBeDefined();
  },
  timeout,
);

test(
  "v2 typed renew and release still use the v2 writer when the selector is enabled",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    f.restart(false);
    expect(await f.send(probe, {})).toMatchObject({ status: 404 });
    const device = await f.send("devices", { device: "laptop", ttlMs });
    expect(device.status).toBe(200);
    const { token } = (device.body as { value: { token: string } }).value;
    const auth = { authorization: `Bearer ${token}` };
    expect(
      await f.send(
        "command",
        {
          op: "issue.create",
          requestId: "create",
          input: { title: "Before" },
          context: { actor },
        },
        auth,
      ),
    ).toMatchObject({ status: 200 });
    expect(
      await f.send(
        "command",
        {
          op: "issue.claim",
          requestId: "claim",
          input: { id: "forge-1", ttlSeconds: 60 },
          context: holder,
        },
        auth,
      ),
    ).toMatchObject({ status: 200, body: { result: { generation: 1 } } });
    expect(
      await f.send(
        "command",
        {
          op: "issue.renew",
          requestId: "renew",
          input: { id: "forge-1", ttlSeconds: 60 },
          context: { ...holder, leaseGeneration: 1 },
        },
        auth,
      ),
    ).toMatchObject({ status: 200, body: { result: { generation: 1 } } });
    expect(
      await f.send(
        "command",
        {
          op: "issue.release",
          requestId: "release",
          input: { id: "forge-1" },
          context: { ...holder, leaseGeneration: 1 },
        },
        auth,
      ),
    ).toMatchObject({ status: 200, body: { result: { id: "forge-1" } } });
  },
  timeout,
);
