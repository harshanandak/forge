import { expect, test } from "bun:test";
import {
  createDeviceLogin,
  type ChallengeState,
  type ChallengeStore,
} from "../../../cloud/src/auth/device-login.ts";
import type { IdentityClaims } from "../../../src/ports/identity.ts";
import { testIdentityVerifier } from "../../contract/lib/identity-verifier.ts";

// Bridge the Worker extension to the test runtime's native comparator.
if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: crypto.timingSafeEqual.bind(crypto),
  });

const sentinel = "upstream-credential-must-never-escape";
const device = { label: "laptop" };
function refused(value: unknown, error: string, interval?: number) {
  expect(value).toEqual({
    ok: false,
    error,
    ...(interval === undefined ? {} : { interval }),
  });
}
async function fixture(maxLiveChallenges?: number) {
  let now = 1_000,
    sequence = 0;
  const state: ChallengeState = { challenges: [], attempts: {} };
  const store: ChallengeStore = {
    conditionalUpdate: (operation) => {
      // Synchronous execution models one atomic shared-storage conditional write.
      // A failed callback cannot leak partially applied changes to another caller.
      const snapshot = structuredClone(state);
      const result = operation(snapshot);
      Object.assign(state, snapshot);
      return result;
    },
  };
  const calls: unknown[] = [];
  const claims = {
    issuer: "https://id.example",
    subject: "Human-A",
    audience: "forge",
    expiresAt: 1_000_000,
    authenticatedAt: 500,
  };
  const verified = await testIdentityVerifier(
    new Map([[sentinel, claims]]),
  ).verify(sentinel, "forge", now);
  if (!verified.ok) throw new Error("Fixture identity refused");
  const options = {
    store,
    project: "p",
    ...(maxLiveChallenges === undefined ? {} : { maxLiveChallenges }),
    userCodeKey: await crypto.subtle.generateKey(
      { name: "HMAC", hash: "SHA-256", length: 256 },
      false,
      ["sign"],
    ),
    now: () => now,
    random: (length: number) =>
      Uint8Array.from({ length }, () => ++sequence % 256),
    issue: (identity: IdentityClaims, info: typeof device) => {
      calls.push({ identity, info });
      return Promise.resolve("forge-device-credential");
    },
  };
  return {
    login: createDeviceLogin(options),
    options,
    state,
    calls,
    identity: verified.identity,
    advance: (seconds: number) => {
      now += seconds * 1_000;
    },
  };
}

test("start returns distinct secret codes and an unambiguous human code stored only as hashes", async () => {
  const f = await fixture(),
    a = await f.login.start(device),
    b = await f.login.start(device);
  expect(a.device_code).toMatch(/^[A-Za-z0-9_-]{43,}$/);
  expect(a.user_code).toMatch(
    /^[BCDFGHJKLMNPQRSTVWXYZ]{4}-[BCDFGHJKLMNPQRSTVWXYZ]{4}$/,
  );
  expect(a.device_code).not.toBe(b.device_code);
  expect(a.user_code).not.toBe(b.user_code);
  expect(a.expires_in).toBeGreaterThan(0);
  expect(a.interval).toBe(5);
  expect(f.state.challenges).toHaveLength(2);
  for (const [index, challenge] of [a, b].entries()) {
    const record = f.state.challenges[index]!;
    for (const [raw, digest] of [
      [challenge.device_code, record.deviceHash],
      [challenge.user_code, record.userHash],
    ]) {
      const hash = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(raw),
      );
      const plain = Array.from(new Uint8Array(hash), (n) =>
        n.toString(16).padStart(2, "0"),
      ).join("");
      if (raw === challenge.device_code) expect(digest).toBe(plain);
      else {
        expect(digest).not.toBe(plain);
        const keyed = await crypto.subtle.sign(
          "HMAC",
          f.options.userCodeKey,
          new TextEncoder().encode("forge/device-login/user-code/v1\0" + raw),
        );
        expect(digest).toBe(
          Array.from(new Uint8Array(keyed), (n) =>
            n.toString(16).padStart(2, "0"),
          ).join(""),
        );
      }
      expect(JSON.stringify(f.state)).not.toContain(raw!);
    }
  }
}, 1_000);
test("explicit approval binds the human and initiating device before one redemption", async () => {
  const f = await fixture(),
    challenge = await f.login.start(device);
  refused(await f.login.poll(challenge.device_code), "authorization_pending");
  expect(f.calls).toHaveLength(0);
  expect(await f.login.approve(challenge.user_code, f.identity)).toEqual({
    ok: true,
  });
  f.advance(challenge.interval);
  expect(await f.login.poll(challenge.device_code)).toEqual({
    ok: true,
    credential: "forge-device-credential",
  });
  expect(f.calls).toEqual([
    {
      identity: {
        issuer: f.identity.issuer,
        subject: f.identity.subject,
        audience: f.identity.audience,
        expiresAt: f.identity.expiresAt,
        authenticatedAt: f.identity.authenticatedAt,
      },
      info: device,
    },
  ]);
  refused(await f.login.poll(challenge.device_code), "invalid_grant");
  refused(
    await f.login.approve(challenge.user_code, f.identity),
    "invalid_user_code",
  );
  expect(f.calls).toHaveLength(1);
}, 1_000);
test("early polling increases the interval by five seconds and keeps approval gated", async () => {
  const f = await fixture(),
    c = await f.login.start(device);
  refused(await f.login.poll(c.device_code), "authorization_pending");
  refused(await f.login.poll(c.device_code), "slow_down", c.interval + 5);
  f.advance(c.interval);
  refused(await f.login.poll(c.device_code), "slow_down", c.interval + 10);
  f.advance(c.interval + 10);
  refused(await f.login.poll(c.device_code), "authorization_pending");
  expect(f.calls).toHaveLength(0);
}, 1_000);
test("expiry at the exact boundary refuses both pending approval and approved redemption", async () => {
  const f = await fixture(),
    pending = await f.login.start(device),
    approved = await f.login.start(device);
  expect(await f.login.approve(approved.user_code, f.identity)).toEqual({
    ok: true,
  });
  f.advance(pending.expires_in);
  refused(
    await f.login.approve(pending.user_code, f.identity),
    "expired_token",
  );
  for (const c of [pending, approved])
    refused(await f.login.poll(c.device_code), "expired_token");
  expect(f.calls).toHaveLength(0);
}, 1_000);
test("denial cannot be changed into approval or redeemed", async () => {
  const f = await fixture(),
    c = await f.login.start(device);
  expect(await f.login.deny(c.user_code, f.identity)).toEqual({ ok: true });
  refused(await f.login.approve(c.user_code, f.identity), "invalid_user_code");
  refused(await f.login.poll(c.device_code), "access_denied");
  expect(f.calls).toHaveLength(0);
}, 1_000);
test("another device code cannot redeem an approved challenge", async () => {
  const f = await fixture(),
    a = await f.login.start(device),
    b = await f.login.start({ label: "other" });
  expect(await f.login.approve(a.user_code, f.identity)).toEqual({ ok: true });
  refused(await f.login.poll(b.device_code), "authorization_pending");
  refused(await f.login.poll("unknown-device"), "invalid_grant");
  expect(f.calls).toHaveLength(0);
  expect(await f.login.poll(a.device_code)).toEqual({
    ok: true,
    credential: "forge-device-credential",
  });
  expect(f.calls).toHaveLength(1);
}, 1_000);
test("an agent identity cannot approve or deny a device login at the engine", async () => {
  const f = await fixture();
  const verified = await testIdentityVerifier(
    new Map([
      [
        sentinel,
        {
          issuer: "https://id.example",
          subject: "Human-A",
          audience: "forge",
          expiresAt: 1_000_000,
          authenticatedAt: 500,
          agent: { id: "agt_engine", taskId: "task_engine" },
        },
      ],
    ]),
  ).verify(sentinel, "forge", 1_000);
  if (!verified.ok) throw new Error("Expected verified agent identity");
  const c = await f.login.start(device);
  refused(
    await f.login.approve(c.user_code, verified.identity),
    "access_denied",
  );
  refused(await f.login.deny(c.user_code, verified.identity), "access_denied");
  refused(await f.login.poll(c.device_code), "authorization_pending");
  expect(f.calls).toHaveLength(0);
  expect(await f.login.approve(c.user_code, f.identity)).toEqual({ ok: true });
}, 1_000);
test("five wrong human codes trigger a bounded shared rate limit across service instances", async () => {
  const f = await fixture(),
    c = await f.login.start(device);
  const attempts = await Promise.all(
    Array.from({ length: 5 }, () =>
      createDeviceLogin(f.options).approve("WRNG-CODE", f.identity),
    ),
  );
  for (const attempt of attempts) refused(attempt, "invalid_user_code");
  const other = createDeviceLogin(f.options);
  refused(await other.approve(c.user_code, f.identity), "rate_limited");
  refused(await other.deny("WRNG-CODE", f.identity), "rate_limited");
  f.advance(60);
  expect(await other.approve(c.user_code, f.identity)).toEqual({ ok: true });
  expect(f.calls).toHaveLength(0);
}, 1_000);
test("concurrent polls across instances call issuance once and never expose upstream credentials", async () => {
  const f = await fixture(),
    c = await f.login.start(device);
  expect(await f.login.approve(c.user_code, f.identity)).toEqual({ ok: true });
  const results = await Promise.all([
    f.login.poll(c.device_code),
    createDeviceLogin(f.options).poll(c.device_code),
  ]);
  expect(results.filter((r) => r.ok)).toHaveLength(1);
  expect(results).toContainEqual({ ok: false, error: "invalid_grant" });
  expect(f.calls).toHaveLength(1);
  const errors = [
    await f.login.poll(sentinel),
    await f.login.approve(sentinel, f.identity),
  ];
  for (const value of [c, results, errors, f.state, f.calls])
    expect(JSON.stringify(value)).not.toContain(sentinel);
}, 1_000);
test("an issuance failure is typed, hides upstream errors and cannot issue again", async () => {
  const f = await fixture();
  const login = createDeviceLogin({
    ...f.options,
    issue: () => {
      f.calls.push("attempt");
      return Promise.reject(new Error(sentinel));
    },
  });
  const c = await login.start(device);
  expect(await login.approve(c.user_code, f.identity)).toEqual({ ok: true });
  refused(await login.poll(c.device_code), "issuance_failed");
  refused(await login.poll(c.device_code), "invalid_grant");
  expect(f.calls).toEqual(["attempt"]);
  expect(JSON.stringify(f.state)).not.toContain(sentinel);
}, 1_000);

test("storage and entropy failures are typed and hide injected error details", async () => {
  const f = await fixture();
  const failure = () => {
    throw new Error(sentinel);
  };
  const login = createDeviceLogin({
    ...f.options,
    store: { conditionalUpdate: failure },
  });
  refused(await login.poll("unknown"), "unavailable");
  refused(await login.approve("unknown", f.identity), "unavailable");
  refused(await login.deny("unknown", f.identity), "unavailable");
  for (const options of [f.options, { ...f.options, random: failure }]) {
    const broken = createDeviceLogin({
      ...options,
      store: { conditionalUpdate: failure },
    });
    await expect(broken.start(device)).rejects.toMatchObject({
      name: "DeviceLoginFailure",
      code: "unavailable",
      message: "Device login could not complete",
    });
  }
}, 1_000);

test("successful approvals cost no guesses and exhausted principals cannot lock out others", async () => {
  for (const alternate of [
    { subject: "Human-B" },
    { issuer: "https://other.example" },
  ]) {
    const f = await fixture();
    const first = await f.login.start(device),
      blocked = await f.login.start(device);
    const allowed = await f.login.start(device);
    expect(await f.login.approve(first.user_code, f.identity)).toEqual({
      ok: true,
    });
    const guesses = await Promise.all(
      Array.from({ length: 5 }, () =>
        createDeviceLogin(f.options).approve("WRNG-CODE", f.identity),
      ),
    );
    for (const guess of guesses) refused(guess, "invalid_user_code");
    refused(await f.login.deny(blocked.user_code, f.identity), "rate_limited");
    const other = await testIdentityVerifier(
      new Map([
        [
          "other",
          {
            ...f.identity,
            ...alternate,
          },
        ],
      ]),
    ).verify("other", "forge", f.options.now());
    if (!other.ok) throw new Error("Fixture identity refused");
    expect(
      await createDeviceLogin(f.options).approve(
        allowed.user_code,
        other.identity,
      ),
    ).toEqual({ ok: true });
    expect(JSON.stringify(f.state)).not.toContain("userCodeKey");
  }
}, 1_000);
test("a spread copy of a minted identity cannot approve a challenge", async () => {
  const f = await fixture(),
    c = await f.login.start(device);
  refused(
    await f.login.approve(c.user_code, { ...f.identity }),
    "access_denied",
  );
  expect(f.calls).toHaveLength(0);
}, 1_000);

test("a transaction throwing after approval or consumption rolls back without issuance", async () => {
  for (const operation of ["approve", "poll"] as const) {
    const f = await fixture(),
      c = await f.login.start(device);
    if (operation === "poll")
      expect(await f.login.approve(c.user_code, f.identity)).toEqual({
        ok: true,
      });
    const before = structuredClone(f.state);
    let mutatedStatus: string | undefined;
    const login = createDeviceLogin({
      ...f.options,
      store: {
        conditionalUpdate: (mutate) =>
          f.options.store.conditionalUpdate((state) => {
            const prior = state.challenges[0]!.status;
            const outcome = mutate(state);
            mutatedStatus = state.challenges[0]!.status;
            if (mutatedStatus === prior) return outcome;
            throw new Error(sentinel);
          }),
      },
    });
    const result =
      operation === "approve"
        ? await login.approve(c.user_code, f.identity)
        : await login.poll(c.device_code);
    refused(result, "unavailable");
    expect(mutatedStatus).toBe(
      operation === "approve" ? "approved" : "consumed",
    );
    expect(f.state).toEqual(before);
    expect(f.calls).toHaveLength(0);
    if (operation === "approve")
      expect(await f.login.approve(c.user_code, f.identity)).toEqual({
        ok: true,
      });
    expect(await f.login.poll(c.device_code)).toEqual({
      ok: true,
      credential: "forge-device-credential",
    });
    expect(f.calls).toHaveLength(1);
  }
}, 1_000);

test("competing approvals bind exactly one of two different principals", async () => {
  const f = await fixture(),
    c = await f.login.start(device);
  const other = await testIdentityVerifier(
    new Map([
      [
        "other",
        {
          issuer: "https://other.example",
          subject: "Human-B",
          audience: f.identity.audience,
          expiresAt: f.identity.expiresAt,
          authenticatedAt: f.identity.authenticatedAt,
        },
      ],
    ]),
  ).verify("other", "forge", f.options.now());
  if (!other.ok) throw new Error("Fixture identity refused");
  const identities = [f.identity, other.identity];
  const results = await Promise.all(
    identities.map((identity) =>
      createDeviceLogin(f.options).approve(c.user_code, identity),
    ),
  );
  expect(results.filter((result) => result.ok)).toHaveLength(1);
  expect(results).toContainEqual({ ok: false, error: "invalid_user_code" });
  const winner = identities[results.findIndex((result) => result.ok)]!;
  expect(f.state.challenges[0]!.identity).toEqual(winner);
  expect(f.calls).toHaveLength(0);
  expect(await f.login.poll(c.device_code)).toEqual({
    ok: true,
    credential: "forge-device-credential",
  });
  expect(f.calls).toEqual([{ identity: winner, info: device }]);
}, 1_000);

test("approval refuses a minted identity at its own expiry while the challenge is live", async () => {
  const f = await fixture();
  const expiring = await testIdentityVerifier(
    new Map([
      [
        "short-lived",
        {
          issuer: f.identity.issuer,
          subject: f.identity.subject,
          audience: f.identity.audience,
          expiresAt: f.options.now() + 1_000,
          authenticatedAt: f.identity.authenticatedAt,
        },
      ],
    ]),
  ).verify("short-lived", "forge", f.options.now());
  if (!expiring.ok) throw new Error("Fixture identity refused");
  const c = await f.login.start(device);
  f.advance((expiring.identity.expiresAt - f.options.now()) / 1_000);
  expect(f.state.challenges[0]!.expiresAt).toBeGreaterThan(f.options.now());
  const before = structuredClone(f.state);
  refused(
    await f.login.approve(c.user_code, expiring.identity),
    "access_denied",
  );
  expect(f.state).toEqual(before);
  expect(f.calls).toHaveLength(0);
}, 1_000);

test("start refuses at the live bound counting pending and approved challenges without echoing codes", async () => {
  const f = await fixture(2),
    pending = await f.login.start(device),
    approved = await f.login.start(device);
  expect(await f.login.approve(approved.user_code, f.identity)).toEqual({
    ok: true,
  });
  const before = structuredClone(f.state);
  await expect(f.login.start(device)).rejects.toMatchObject({
    name: "DeviceLoginFailure",
    code: "capacity_exceeded",
    message: "Device login could not complete",
  });
  expect(f.state).toEqual(before);
  expect(f.calls).toHaveLength(0);
  for (const code of [
    pending.device_code,
    pending.user_code,
    approved.device_code,
    approved.user_code,
  ])
    expect(JSON.stringify(f.state)).not.toContain(code);
}, 1_000);

test("concurrent starts across instances cannot exceed the injected live bound", async () => {
  const f = await fixture(1);
  const results = await Promise.allSettled([
    f.login.start(device),
    createDeviceLogin(f.options).start(device),
  ]);
  expect(
    results.filter((result) => result.status === "fulfilled"),
  ).toHaveLength(1);
  const rejected = results.find((result) => result.status === "rejected");
  expect(rejected?.reason).toMatchObject({
    name: "DeviceLoginFailure",
    code: "capacity_exceeded",
  });
  expect(f.state.challenges).toHaveLength(1);
  expect(f.calls).toHaveLength(0);
}, 1_000);

test("start cleans expired pending and approved records at the exact boundary and admits again", async () => {
  for (const approve of [false, true]) {
    const f = await fixture(1),
      expired = await f.login.start(device);
    if (approve)
      expect(await f.login.approve(expired.user_code, f.identity)).toEqual({
        ok: true,
      });
    f.advance(expired.expires_in);
    const current = await f.login.start(device);
    expect(f.state.challenges).toHaveLength(1);
    expect(f.state.challenges[0]!.status).toBe("pending");
    refused(await f.login.poll(expired.device_code), "invalid_grant");
    refused(await f.login.poll(current.device_code), "authorization_pending");
    expect(f.calls).toHaveLength(0);
  }
}, 1_000);

test("start removes consumed and denied records before admitting a challenge", async () => {
  const f = await fixture(2),
    consumed = await f.login.start(device),
    denied = await f.login.start(device);
  expect(await f.login.approve(consumed.user_code, f.identity)).toEqual({
    ok: true,
  });
  expect(await f.login.poll(consumed.device_code)).toEqual({
    ok: true,
    credential: "forge-device-credential",
  });
  expect(await f.login.deny(denied.user_code, f.identity)).toEqual({
    ok: true,
  });
  await f.login.start(device);
  expect(f.state.challenges).toHaveLength(1);
  expect(f.state.challenges[0]!.status).toBe("pending");
  for (const c of [consumed, denied])
    refused(await f.login.poll(c.device_code), "invalid_grant");
  expect(f.calls).toHaveLength(1);
}, 1_000);

test("start cleanup preserves unexpired pending and approved challenges", async () => {
  const f = await fixture(3),
    pending = await f.login.start(device),
    approved = await f.login.start(device);
  expect(await f.login.approve(approved.user_code, f.identity)).toEqual({
    ok: true,
  });
  const before = structuredClone(f.state.challenges);
  f.advance(pending.expires_in - 1);
  await f.login.start(device);
  expect(f.state.challenges).toHaveLength(3);
  expect(f.state.challenges.slice(0, 2)).toEqual(before);
  refused(await f.login.poll(pending.device_code), "authorization_pending");
  expect(await f.login.poll(approved.device_code)).toEqual({
    ok: true,
    credential: "forge-device-credential",
  });
  expect(f.calls).toHaveLength(1);
}, 1_000);

test("poll refuses pending row edited to approved without a MAC", async () => {
  const f = await fixture();
  const c = await f.login.start(device);
  const record = f.state.challenges[0]!;
  record.status = "approved";
  record.identity = {
    issuer: f.identity.issuer,
    subject: f.identity.subject,
    audience: f.identity.audience,
    expiresAt: f.identity.expiresAt,
    authenticatedAt: f.identity.authenticatedAt,
  };
  refused(await f.login.poll(c.device_code), "access_denied");
  expect(f.calls).toHaveLength(0);
}, 1_000);

test("poll refuses an approved row with a missing MAC", async () => {
  const f = await fixture();
  const c = await f.login.start(device);
  expect(await f.login.approve(c.user_code, f.identity)).toEqual({ ok: true });
  delete f.state.challenges[0]!.approvalMac;
  refused(await f.login.poll(c.device_code), "access_denied");
  expect(f.calls).toHaveLength(0);
}, 1_000);

test("poll refuses a MAC copied from another challenge", async () => {
  const f = await fixture();
  const a = await f.login.start(device);
  const b = await f.login.start(device);
  expect(await f.login.approve(a.user_code, f.identity)).toEqual({ ok: true });
  expect(await f.login.approve(b.user_code, f.identity)).toEqual({ ok: true });
  f.state.challenges[1]!.approvalMac = f.state.challenges[0]!.approvalMac!;
  refused(await f.login.poll(b.device_code), "access_denied");
  expect(f.calls).toHaveLength(0);
}, 1_000);

test("poll refuses every tampered bound field on an approved row", async () => {
  const mutations: [string, (r: ChallengeState["challenges"][0]) => void][] = [
    [
      "id",
      (r) => {
        r.id = "0".repeat(32);
      },
    ],
    [
      "deviceHash",
      (r) => {
        r.deviceHash = "0".repeat(64);
      },
    ],
    [
      "userHash",
      (r) => {
        r.userHash = "0".repeat(64);
      },
    ],
    [
      "device",
      (r) => {
        r.deviceInfo = { ...r.deviceInfo, label: "other" };
      },
    ],
    [
      "session",
      (r) => {
        r.deviceInfo = { ...r.deviceInfo, session: "other-s" };
      },
    ],
    [
      "fanout",
      (r) => {
        r.deviceInfo = { ...r.deviceInfo, fanout: true };
      },
    ],
    [
      "issuer",
      (r) => {
        r.identity = { ...r.identity!, issuer: "https://evil.example" };
      },
    ],
    [
      "subject",
      (r) => {
        r.identity = { ...r.identity!, subject: "evil" };
      },
    ],
    [
      "audience",
      (r) => {
        r.identity = { ...r.identity!, audience: "other" };
      },
    ],
    [
      "identity.expiresAt",
      (r) => {
        r.identity = { ...r.identity!, expiresAt: r.identity!.expiresAt + 1 };
      },
    ],
    [
      "identity.authenticatedAt",
      (r) => {
        r.identity = {
          ...r.identity!,
          authenticatedAt: r.identity!.authenticatedAt + 1,
        };
      },
    ],
    [
      "expiresAt",
      (r) => {
        r.expiresAt += 1;
      },
    ],
  ];
  for (const [, mutate] of mutations) {
    const f = await fixture();
    const c = await f.login.start({ label: "laptop", session: "s1" });
    expect(await f.login.approve(c.user_code, f.identity)).toEqual({
      ok: true,
    });
    const record = f.state.challenges[0]!;
    const expectedHash = record.deviceHash;
    mutate(record);
    if (record.deviceHash !== expectedHash) {
      refused(await f.login.poll(c.device_code), "invalid_grant");
    } else {
      refused(await f.login.poll(c.device_code), "access_denied");
    }
    expect(f.calls).toHaveLength(0);
  }
}, 5_000);

test("poll verifies project and incarnation bindings", async () => {
  const f = await fixture();
  const c = await f.login.start(device);
  expect(await f.login.approve(c.user_code, f.identity)).toEqual({ ok: true });
  refused(
    await createDeviceLogin({ ...f.options, project: "other" }).poll(
      c.device_code,
    ),
    "access_denied",
  );
  refused(
    await createDeviceLogin({ ...f.options, incarnation: "inc-1" }).poll(
      c.device_code,
    ),
    "access_denied",
  );
  expect(f.calls).toHaveLength(0);
  const v3 = await fixture();
  const v3Login = createDeviceLogin({ ...v3.options, incarnation: "inc-1" });
  const v3c = await v3Login.start(device);
  expect(await v3Login.approve(v3c.user_code, v3.identity)).toEqual({
    ok: true,
  });
  refused(
    await createDeviceLogin({ ...v3.options, incarnation: "inc-2" }).poll(
      v3c.device_code,
    ),
    "access_denied",
  );
  expect(v3.calls).toHaveLength(0);
  expect(await v3Login.poll(v3c.device_code)).toEqual({
    ok: true,
    credential: "forge-device-credential",
  });
  expect(v3.calls).toHaveLength(1);
}, 1_000);

test("approve refuses a pending row without a challenge MAC while deny still works", async () => {
  const f = await fixture();
  const c = await f.login.start(device);
  delete f.state.challenges[0]!.challengeMac;
  refused(await f.login.approve(c.user_code, f.identity), "invalid_user_code");
  expect(f.state.challenges[0]!.status).toBe("pending");
  expect(f.state.challenges[0]!.identity).toBeUndefined();
  expect(await f.login.deny(c.user_code, f.identity)).toEqual({ ok: true });
  expect(f.state.challenges[0]!.status).toBe("denied");
  expect(f.calls).toHaveLength(0);
}, 1_000);

test("approve refuses a challenge MAC copied from another pending row", async () => {
  const f = await fixture();
  const a = await f.login.start(device);
  const b = await f.login.start(device);
  f.state.challenges[1]!.challengeMac = f.state.challenges[0]!.challengeMac!;
  refused(await f.login.approve(b.user_code, f.identity), "invalid_user_code");
  expect(f.state.challenges[1]!.status).toBe("pending");
  expect(await f.login.approve(a.user_code, f.identity)).toEqual({ ok: true });
}, 1_000);

test("approve refuses every tampered bound field on a pending row", async () => {
  const mutations: [string, (r: ChallengeState["challenges"][0]) => void][] = [
    [
      "id",
      (r) => {
        r.id = "0".repeat(32);
      },
    ],
    [
      "deviceHash",
      (r) => {
        r.deviceHash = "0".repeat(64);
      },
    ],
    [
      "userHash",
      (r) => {
        r.userHash = "0".repeat(64);
      },
    ],
    [
      "device",
      (r) => {
        r.deviceInfo = { ...r.deviceInfo, label: "other" };
      },
    ],
    [
      "session",
      (r) => {
        r.deviceInfo = { ...r.deviceInfo, session: "other-s" };
      },
    ],
    [
      "fanout",
      (r) => {
        r.deviceInfo = { ...r.deviceInfo, fanout: true };
      },
    ],
    [
      "expiresAt",
      (r) => {
        r.expiresAt += 1;
      },
    ],
  ];
  for (const [, mutate] of mutations) {
    const f = await fixture();
    const c = await f.login.start({ label: "laptop", session: "s1" });
    mutate(f.state.challenges[0]!);
    refused(
      await f.login.approve(c.user_code, f.identity),
      "invalid_user_code",
    );
    expect(f.state.challenges[0]!.status).toBe("pending");
    expect(f.state.challenges[0]!.approvalMac).toBeUndefined();
    expect(f.calls).toHaveLength(0);
  }
}, 5_000);

test("approve verifies project and incarnation bindings on pending rows", async () => {
  const f = await fixture();
  const c = await f.login.start(device);
  refused(
    await createDeviceLogin({ ...f.options, project: "other" }).approve(
      c.user_code,
      f.identity,
    ),
    "invalid_user_code",
  );
  refused(
    await createDeviceLogin({ ...f.options, incarnation: "inc-1" }).approve(
      c.user_code,
      f.identity,
    ),
    "invalid_user_code",
  );
  expect(f.state.challenges[0]!.status).toBe("pending");
  const v3 = await fixture();
  const v3Login = createDeviceLogin({ ...v3.options, incarnation: "inc-1" });
  const v3c = await v3Login.start(device);
  refused(
    await createDeviceLogin({ ...v3.options, incarnation: "inc-2" }).approve(
      v3c.user_code,
      v3.identity,
    ),
    "invalid_user_code",
  );
  expect(v3.state.challenges[0]!.status).toBe("pending");
  expect(await v3Login.approve(v3c.user_code, v3.identity)).toEqual({
    ok: true,
  });
}, 1_000);
const action = {
  kind: "serve.up",
  project: "workshop",
  address: "127.0.0.1",
  port: 8000,
  background: false,
  folderLabel: "repo",
  nonce: "a".repeat(64),
  argsHash: "b".repeat(64),
  deviceKeyId: "c".repeat(64),
} as const;
async function home(owner = true, authenticatedAt = 1500, agent = false) {
  const f = await fixture();
  const login = createDeviceLogin({
    ...f.options,
    homeStart: {
      isOwner: (_, start) => owner && start.project === action.project,
      grant: () => Promise.resolve("signed"),
    },
  });
  const challenge = await login.start(
    { ...device, deviceKeyId: action.deviceKeyId },
    action,
  );
  f.advance(1);
  const proof = await testIdentityVerifier(
    new Map([
      [
        sentinel,
        {
          issuer: f.identity.issuer,
          subject: f.identity.subject,
          audience: "forge",
          expiresAt: 1000000,
          authenticatedAt,
          ...(agent ? { agent: { id: "bot" } } : {}),
        },
      ],
    ]),
  ).verify(sentinel, "forge", 2000);
  if (!proof.ok) throw new Error("Invalid fixture");
  return { ...f, login, ...challenge, identity: proof.identity };
}
test("Home rejects a different machine key", async () => {
  const f = await home();
  await expect(
    f.login.start({ ...device, deviceKeyId: action.nonce }, action),
  ).rejects.toThrow();
}, 5000);
test("simultaneous Home approvals give one grant", async () => {
  const f = await home();
  const approve = () => f.login.approve(f.user_code, f.identity);
  expect(
    (await Promise.all([approve(), approve()])).filter((r) => r.ok),
  ).toHaveLength(1);
  expect(await f.login.poll(f.device_code)).toEqual({
    ok: true,
    grant: "signed",
  });
  refused(await f.login.poll(f.device_code), "invalid_grant");
}, 5000);
test("losing Home support before approval refuses", async () => {
  const f = await home();
  refused(
    await createDeviceLogin(f.options).approve(f.user_code, f.identity),
    "access_denied",
  );
}, 5000);
test("redemption rechecks ownership for this Home and spends a failed approval", async () => {
  for (const mode of ["missing", "changed", "failed"]) {
    const f = await home();
    expect((await f.login.approve(f.user_code, f.identity)).ok).toBe(true);
    let signed = false;
    const login = createDeviceLogin({
      ...f.options,
      ...(mode === "missing"
        ? {}
        : {
            homeStart: {
              isOwner: (identity, start) =>
                mode === "failed" &&
                identity.subject === f.identity.subject &&
                start.project === action.project,
              grant: () => {
                signed = true;
                return Promise.reject(new Error("failed"));
              },
            },
          }),
    });
    const result = await login.poll(f.device_code);
    expect(result).toMatchObject({
      ok: false,
      error: mode === "failed" ? "issuance_failed" : "access_denied",
    });
    if (mode === "failed")
      expect("message" in result && result.message).toContain(
        "serve up --approve",
      );
    expect(signed).toBe(mode === "failed");
    refused(await f.login.poll(f.device_code), "invalid_grant");
  }
}, 5000);
test("stored purpose swap cannot turn Home into login", async () => {
  const f = await home();
  delete f.state.challenges[0]!.purpose;
  f.advance(1);
  expect((await f.login.approve(f.user_code, f.identity)).ok).toBe(false);
}, 5000);
test("stale sign-in cannot approve Home", async () => {
  const f = await home(true, 1000);
  expect((await f.login.approve(f.user_code, f.identity)).ok).toBe(false);
}, 5000);

test("Home requires configured grant and fresh human owner", async () => {
  const plain = await fixture();
  await expect(plain.login.start(device, action)).rejects.toThrow();
  for (const f of [
    await home(false),
    await home(true, 1500, true),
    await home(true, 999),
  ]) {
    expect((await f.login.approve(f.user_code, f.identity)).ok).toBe(false);
  }
}, 5000);
test("the service project determines who approves and the action project names the new Home, consumed once without a credential", async () => {
  const f = await home();
  expect((await f.login.approve(f.user_code, f.identity)).ok).toBe(true);
  const results = await Promise.all([
    f.login.poll(f.device_code),
    f.login.poll(f.device_code),
  ]);
  expect(results.filter((r) => r.ok)).toEqual([{ ok: true, grant: "signed" }]);
  expect(f.calls).toEqual([]);
}, 5000);
test("Home denial and expiry remain terminal across clock changes", async () => {
  const f = await home();
  await f.login.deny(f.user_code, f.identity);
  expect((await f.login.approve(f.user_code, f.identity)).ok).toBe(false);
  expect(await f.login.poll(f.device_code)).toEqual({
    ok: false,
    error: "access_denied",
    message:
      "Home start denied. Request a new approval with serve up --approve.",
  });
  for (const delta of [899, -2, -0.75]) {
    const g = await home();
    await g.login.approve(g.user_code, g.identity);
    g.advance(delta);
    refused(await g.login.poll(g.device_code), "expired_token");
    g.advance(-delta);
    refused(await g.login.poll(g.device_code), "invalid_grant");
  }
}, 5000);
test("both MACs bind every Home field, creation and purpose", async () => {
  for (const approved of [false, true]) {
    for (const patch of [
      { port: 80 },
      { address: "::1" },
      { background: true },
      { folderLabel: "other" },
      { project: "q" },
      { kind: "login" },
      { nonce: action.argsHash },
      { argsHash: action.nonce },
      { deviceKeyId: action.nonce },
      { extra: true },
      null,
      undefined,
    ]) {
      const f = await home();
      if (approved)
        expect((await f.login.approve(f.user_code, f.identity)).ok).toBe(true);
      const row = f.state.challenges[0]!;
      if (patch === null) row.purpose!.createdAt--;
      else if (!patch) delete row.purpose;
      else Object.assign(row.purpose!.action, patch);
      expect(
        (approved
          ? await f.login.poll(f.device_code)
          : await f.login.approve(f.user_code, f.identity)
        ).ok,
      ).toBe(false);
      expect(f.calls).toEqual([]);
    }
    const f = await home();
    const plain = await f.login.start(device);
    if (approved) await f.login.approve(plain.user_code, f.identity);
    f.state.challenges[1]!.purpose = f.state.challenges[0]!.purpose!;
    expect(
      (approved
        ? await f.login.poll(plain.device_code)
        : await f.login.approve(plain.user_code, f.identity)
      ).ok,
    ).toBe(false);
  }
}, 5000);
test("pre-Home challenge MAC still approves and issues login only", async () => {
  const f = await fixture();
  const c = await f.login.start(device);
  const r = f.state.challenges[0]!;
  const old = [
    "p",
    null,
    r.id,
    r.deviceHash,
    r.userHash,
    device.label,
    null,
    false,
    r.expiresAt,
  ];
  const mac = await crypto.subtle.sign(
    "HMAC",
    f.options.userCodeKey,
    new TextEncoder().encode(
      "forge/device-login/challenge/v1\0" + JSON.stringify(old),
    ),
  );
  r.challengeMac = Buffer.from(mac).toString("hex");
  const login = createDeviceLogin({
    ...f.options,
    homeStart: {
      isOwner: () => false,
      grant: () => Promise.reject(new Error("wrong purpose")),
    },
  });
  expect((await login.approve(c.user_code, f.identity)).ok).toBe(true);
  expect(await login.poll(c.device_code)).toEqual({
    ok: true,
    credential: "forge-device-credential",
  });
}, 5000);
