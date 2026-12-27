import { timingSafeEqual } from "node:crypto";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import {
  guardFixture,
  noWrites,
  probe,
  portableOf,
  portableUpload,
} from "./v3-project.fixture.ts";
import {
  capacityFixture,
  cold,
  fillTranscript,
} from "./v3-capacity-boundary.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const timeout = 30_000;
const t0 = Date.parse("2026-11-20T12:00:00.000Z");
const leaseMs = 60_000;
const tokenMs = 3_600_000;
const expiry = t0 + 2 * tokenMs;
const env = { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" };
const actor = { kind: "agent", id: "fixture" } as const;
const session = { id: "fixture" };
const holder = { actor, session };
const subject = "work-1";
type Fixture = ReturnType<typeof guardFixture>;
type Reply = Awaited<ReturnType<Fixture["send"]>>;
type Kind = "raw" | "typed";

beforeEach(() => setSystemTime(t0));
afterEach(() => setSystemTime());

const headers = (owner = "laptop") => ({
  "X-Forge-Owner": owner,
  "X-Forge-Owner-Expires": String(expiry),
});
const commitCount = ({ db }: Fixture) =>
  db
    .query<{ n: number }, []>("SELECT count(*) AS n FROM cloud_v3_commits")
    .get()!.n;
const errorOf = (reply: Reply) =>
  (reply.body as { error?: { code?: string; lease?: { expiresAt?: string } } })
    .error;

async function provision(f: Fixture) {
  expect((await f.send(probe, {})).status).toBe(200);
}

async function claim(kind: Kind, f: Fixture, requestId = "claim") {
  if (kind === "raw")
    return f.send(
      `${probe}/claim`,
      { subject, holder, requestId, ttlMs: leaseMs },
      headers(),
    );
  expect(
    (
      await f.send(
        `${probe}/command`,
        {
          op: "issue.create",
          requestId: `${requestId}-create`,
          input: { title: "Inbound renew" },
          context: { actor },
        },
        headers(),
      )
    ).status,
  ).toBe(200);
  return f.send(
    `${probe}/command`,
    {
      op: "issue.claim",
      requestId,
      input: { id: "forge-1", ttlSeconds: leaseMs / 1000 },
      context: holder,
    },
    headers(),
  );
}

async function renew(
  kind: Kind,
  f: Fixture,
  requestId: string,
  ttl = leaseMs,
  generation = 1,
  renewer: typeof holder = holder,
  tokenExpiry = expiry,
) {
  if (kind === "raw")
    return f.send(
      `${probe}/renew`,
      { subject, holder: renewer, requestId, generation, ttlMs: ttl },
      { ...headers(), "X-Forge-Owner-Expires": String(tokenExpiry) },
    );
  return f.send(
    `${probe}/command`,
    {
      op: "issue.renew",
      requestId,
      input: { id: "forge-1", ttlSeconds: ttl / 1000 },
      context: { ...renewer, leaseGeneration: generation },
    },
    { ...headers(), "X-Forge-Owner-Expires": String(tokenExpiry) },
  );
}

const grantedExpiry = (kind: Kind, reply: Reply) =>
  kind === "raw"
    ? (reply.body as { value?: { expiresAt?: string } }).value?.expiresAt
    : (reply.body as { result?: { expiresAt?: string } }).result?.expiresAt;

test.each(["raw", "typed"] as const)(
  "an in-bound %s renew writes no row and returns the persisted expiry",
  async (kind) => {
    const f = guardFixture(env);
    using _db = f.db;
    await provision(f);
    const claimed = await claim(kind, f);
    expect(claimed.status).toBe(200);
    const persisted = grantedExpiry(kind, claimed);
    const frames = commitCount(f);
    setSystemTime(t0 + leaseMs / 4);
    const effects = f.observeEffects();
    const renewed = await renew(kind, f, "inbound");
    expect(renewed.status).toBe(200);
    expect(grantedExpiry(kind, renewed)).toBe(persisted);
    expect(effects()).toEqual(noWrites);
    expect(commitCount(f)).toBe(frames);
  },
  timeout,
);

test.each(["raw", "typed"] as const)(
  "a %s renew past the half-life writes one row and returns the requested expiry",
  async (kind) => {
    const f = guardFixture(env);
    using _db = f.db;
    await provision(f);
    expect((await claim(kind, f)).status).toBe(200);
    const frames = commitCount(f);
    const at = t0 + leaseMs / 2 + 1;
    setSystemTime(at);
    const effects = f.observeEffects();
    const renewed = await renew(kind, f, "past-half");
    expect(renewed.status).toBe(200);
    expect(grantedExpiry(kind, renewed)).toBe(
      new Date(at + leaseMs).toISOString(),
    );
    expect(effects()).toEqual({
      sqlWriteAttempts: 1,
      alarmWrites: 0,
      sqlAndKvIntact: false,
    });
    expect(commitCount(f)).toBe(frames + 1);
  },
  timeout,
);

test(
  "a restart after an in-bound raw renew sees only the persisted bound",
  async () => {
    const f = guardFixture(env);
    using _db = f.db;
    await provision(f);
    const device = await f.send("devices", {
      device: "laptop",
      session: "fixture",
      ttlMs: tokenMs,
    });
    expect(device.status).toBe(200);
    const { token } = (device.body as { value: { token: string } }).value;
    const claimed = await claim("raw", f);
    expect(claimed.status).toBe(200);
    const persisted = grantedExpiry("raw", claimed);
    const frames = commitCount(f);
    setSystemTime(t0 + leaseMs / 4);
    const effects = f.observeEffects();
    expect((await renew("raw", f, "before-restart")).status).toBe(200);
    expect(effects()).toEqual(noWrites);
    expect(commitCount(f)).toBe(frames);
    f.restart();
    const held = await f.send(`holder?subject=${subject}`, undefined, {
      authorization: `Bearer ${token}`,
    });
    expect(grantedExpiry("raw", held)).toBe(persisted);
    const blocked = await f.send(
      `${probe}/claim`,
      {
        subject,
        holder,
        requestId: "other-before-expiry",
        ttlMs: leaseMs,
      },
      headers("tablet"),
    );
    expect(blocked.status).toBe(409);
    expect(errorOf(blocked)).toMatchObject({
      code: "LEASE_HELD",
      lease: { expiresAt: persisted },
    });
    setSystemTime(t0 + leaseMs);
    const reclaimed = await f.send(
      `${probe}/claim`,
      {
        subject,
        holder,
        requestId: "other-after-expiry",
        ttlMs: leaseMs,
      },
      headers("tablet"),
    );
    expect(reclaimed.status).toBe(200);
    expect(reclaimed.body).toMatchObject({
      ok: true,
      value: {
        generation: 2,
        expiresAt: new Date(t0 + 2 * leaseMs).toISOString(),
      },
    });
    const stale = await renew("raw", f, "old-holder-renew");
    expect(stale.status).toBe(409);
    expect(errorOf(stale)?.code).toBe("LEASE_STALE");
  },
  timeout,
);

test.each(["raw", "typed"] as const)(
  "a shorter %s renew is a real append that shortens the lease",
  async (kind) => {
    const f = guardFixture(env);
    using _db = f.db;
    await provision(f);
    expect((await claim(kind, f)).status).toBe(200);
    const frames = commitCount(f);
    const at = t0 + leaseMs / 4;
    setSystemTime(at);
    const effects = f.observeEffects();
    const renewed = await renew(kind, f, "shorter", leaseMs / 2);
    expect(renewed.status).toBe(200);
    expect(grantedExpiry(kind, renewed)).toBe(
      new Date(at + leaseMs / 2).toISOString(),
    );
    expect(effects()).toEqual({
      sqlWriteAttempts: 1,
      alarmWrites: 0,
      sqlAndKvIntact: false,
    });
    expect(commitCount(f)).toBe(frames + 1);
  },
  timeout,
);

test.each(["raw", "typed"] as const)(
  "an unrecorded %s in-bound renew re-runs and a recorded one replays",
  async (kind) => {
    const f = guardFixture(env);
    using _db = f.db;
    await provision(f);
    const claimed = await claim(kind, f);
    expect(claimed.status).toBe(200);
    const persisted = grantedExpiry(kind, claimed);
    setSystemTime(t0 + leaseMs / 4);
    const first = await renew(kind, f, "renew-inbound");
    expect(first.status).toBe(200);
    expect(grantedExpiry(kind, first)).toBe(persisted);
    setSystemTime(t0 + leaseMs / 3);
    const repeatEffects = f.observeEffects();
    const repeat = await renew(kind, f, "renew-inbound");
    expect(repeat.status).toBe(200);
    expect(grantedExpiry(kind, repeat)).toBe(persisted);
    expect(repeatEffects()).toEqual(noWrites);
    const at = t0 + leaseMs / 2 + 1;
    setSystemTime(at);
    const recorded = await renew(kind, f, "renew-recorded");
    expect(recorded.status).toBe(200);
    expect(grantedExpiry(kind, recorded)).toBe(
      new Date(at + leaseMs).toISOString(),
    );
    setSystemTime(at + 1000);
    const replayEffects = f.observeEffects();
    const replayed = await renew(kind, f, "renew-recorded");
    expect(replayed).toEqual(recorded);
    expect(replayEffects()).toEqual(noWrites);
  },
  timeout,
);

test.each(["raw", "typed"] as const)(
  "a %s renew that changes the holder labels is a real append that stores them",
  async (kind) => {
    const f = guardFixture(env);
    using _db = f.db;
    await provision(f);
    expect((await claim(kind, f)).status).toBe(200);
    const frames = commitCount(f);
    const at = t0 + leaseMs / 4;
    setSystemTime(at);
    const relabelled = {
      actor,
      session: { ...session, agent: "relabelled", harness: "other" },
    };
    const renewed = await renew(kind, f, "relabel", leaseMs, 1, relabelled);
    expect(renewed.status).toBe(200);
    expect(grantedExpiry(kind, renewed)).toBe(
      new Date(at + leaseMs).toISOString(),
    );
    expect(commitCount(f)).toBe(frames + 1);
    if (kind === "raw")
      expect(renewed.body).toMatchObject({ value: { holder: relabelled } });
    setSystemTime(at + 1);
    const effects = f.observeEffects();
    const again = await renew(kind, f, "relabel-again", leaseMs, 1, relabelled);
    expect(again.status).toBe(200);
    expect(grantedExpiry(kind, again)).toBe(
      new Date(at + leaseMs).toISOString(),
    );
    expect(effects()).toEqual(noWrites);
  },
  timeout,
);

const heldRefusal = {
  code: "INPUT_CONFLICT",
  message: "The project is held for migration",
};

test.each(["raw", "typed"] as const)(
  "a migration hold answers an early %s renew from the stored expiry and refuses a later one, writing nothing",
  async (kind) => {
    const f = guardFixture(env);
    using _db = f.db;
    await provision(f);
    const claimed = await claim(kind, f);
    expect(claimed.status).toBe(200);
    const persisted = grantedExpiry(kind, claimed);
    expect(persisted).toBe(new Date(t0 + leaseMs).toISOString());
    expect((await f.send("hold", { action: "hold" })).status).toBe(200);
    const effects = f.observeEffects();
    setSystemTime(t0 + leaseMs / 4);
    const early = await renew(kind, f, "held-early");
    expect(early.status).toBe(200);
    expect(grantedExpiry(kind, early)).toBe(persisted);
    const stranger = { actor, session: { id: "stranger" } };
    const foreign = await renew(kind, f, "foreign", leaseMs, 1, stranger);
    expect(foreign.status).toBe(409);
    setSystemTime(t0 + leaseMs / 2 + 1);
    const later = await renew(kind, f, "held-later");
    expect(later.status).toBe(409);
    expect(errorOf(later)).toMatchObject(heldRefusal);
    expect(effects()).toEqual(noWrites);
  },
  timeout,
);

test.each(["raw", "typed"] as const)(
  "an early %s renew leaves its request id free until a renew is recorded under it",
  async (kind) => {
    const f = guardFixture(env);
    using _db = f.db;
    await provision(f);
    expect((await claim(kind, f)).status).toBe(200);
    const at = t0 + leaseMs / 4;
    setSystemTime(at);
    expect((await renew(kind, f, "reused")).status).toBe(200);
    const recorded = await renew(kind, f, "reused", 2 * leaseMs);
    expect(recorded.status).toBe(200);
    expect(grantedExpiry(kind, recorded)).toBe(
      new Date(at + 2 * leaseMs).toISOString(),
    );
    const changed = await renew(kind, f, "reused");
    expect(changed.status).toBe(409);
    expect(errorOf(changed)?.code).toBe("INPUT_CONFLICT");
  },
  timeout,
);

for (const kind of ["raw", "typed"] as const) {
  test.each([leaseMs, leaseMs / 2])(
    `a ${kind} renewal with half remaining and TTL %i preserves the stored expiry`,
    async (ttl) => {
      const f = guardFixture(env);
      using _db = f.db;
      await provision(f);
      expect((await claim(kind, f)).status).toBe(200);
      setSystemTime(t0 + leaseMs / 2);
      const effects = f.observeEffects();
      const reply = await renew(kind, f, "boundary", ttl);
      expect(reply.status).toBe(200);
      expect(grantedExpiry(kind, reply)).toBe(
        new Date(t0 + leaseMs).toISOString(),
      );
      expect(effects()).toEqual(noWrites);
    },
    timeout,
  );

  test(
    `a ${kind} early renewal cannot change holder or exceed token lifetime`,
    async () => {
      const f = guardFixture(env);
      using _db = f.db;
      await provision(f);
      expect((await claim(kind, f)).status).toBe(200);
      setSystemTime(t0 + leaseMs / 4);
      const other = await renew(kind, f, "foreign", leaseMs, 1, {
        actor,
        session: { id: "other" },
      });
      expect(other.status).toBe(409);
      expect(errorOf(other)?.code).toBe("LEASE_NOT_HELD");
      const beyond = await renew(
        kind,
        f,
        "beyond",
        leaseMs,
        1,
        holder,
        t0 + leaseMs,
      );
      expect(beyond.status).toBe(400);
      expect(errorOf(beyond)?.code).toBe("INPUT_INVALID");
      setSystemTime(t0 + leaseMs);
      const expired = await renew(kind, f, "expired");
      expect(expired.status).toBe(409);
      expect(errorOf(expired)?.code).toBe("LEASE_EXPIRED");
    },
    timeout,
  );

  test(
    `an early ${kind} renewal leaves its request id free for release and cannot revive the released lease`,
    async () => {
      const f = guardFixture(env);
      using _db = f.db;
      await provision(f);
      expect((await claim(kind, f)).status).toBe(200);
      setSystemTime(t0 + leaseMs / 4);
      const requestId = "shared";
      expect((await renew(kind, f, requestId)).status).toBe(200);
      const released =
        kind === "raw"
          ? await f.send(
              probe + "/release",
              { subject, holder, generation: 1, requestId },
              headers(),
            )
          : await f.send(
              probe + "/command",
              {
                op: "issue.release",
                requestId,
                input: { id: "forge-1" },
                context: { ...holder, leaseGeneration: 1 },
              },
              headers(),
            );
      expect(released.status).toBe(200);
      const after = await renew(kind, f, "after-release");
      expect(after.status).toBe(409);
      expect(errorOf(after)?.code).toBe("LEASE_NOT_HELD");
    },
    timeout,
  );

  test(
    `a stopped restore refuses an early ${kind} renewal`,
    async () => {
      const f = guardFixture(env);
      using _db = f.db;
      await provision(f);
      expect((await claim(kind, f)).status).toBe(200);
      expect((await f.send(probe + "/checkpoint", {})).status).toBe(200);
      expect(commitCount(f)).toBe(0);
      const target = guardFixture(env);
      using _target = target.db;
      const snapshot = portableOf(f);
      const upload = portableUpload(target, snapshot);
      for (const page of snapshot.pages.keys())
        expect((await upload(page)).status).toBe(200);
      setSystemTime(t0 + leaseMs / 4);
      const stopped = await renew(kind, target, "stopped");
      expect(stopped.status).toBe(409);
      expect(errorOf(stopped)).toMatchObject({
        code: "INPUT_CONFLICT",
        message: "The restored project is stopped",
      });
    },
    timeout,
  );

  test(
    `an early ${kind} renewal needs no transcript capacity`,
    async () => {
      const f = capacityFixture(env);
      using _db = f.db;
      await provision(f);
      expect((await claim(kind, f)).status).toBe(200);
      setSystemTime(t0 + leaseMs / 4);
      fillTranscript(f, cold(f), 0);
      f.restart();
      const effects = f.observeEffects();
      const reply = await renew(kind, f, "full");
      expect(reply.status).toBe(200);
      expect(grantedExpiry(kind, reply)).toBe(
        new Date(t0 + leaseMs).toISOString(),
      );
      expect(effects()).toEqual(noWrites);
    },
    timeout,
  );
}
