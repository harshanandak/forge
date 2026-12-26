import { test, expect } from "bun:test";
import { inspect } from "node:util";
import { ForgeFailure } from "../../../src/contract/failure.ts";
import type { LeaseFactory, Binding } from "../../../src/ports/secret-lease.ts";
const req = {
  deviceId: "a",
  digest: "a".repeat(64),
  level: 1,
  seconds: 300,
} as const;
const planted = crypto.randomUUID();
const approval = "SECRET_APPROVAL_REQUIRED",
  mismatch = "SECRET_DIGEST_MISMATCH",
  expired = "SECRET_LEASE_EXPIRED",
  failed = "SECRET_CONSUMER_FAILED";
function refuses(fn: () => unknown, code: string) {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ForgeFailure);
    expect(error).toMatchObject({ error: { code, retry: "never" } });
    expect((error as Error).cause).toBeUndefined();
    expect(
      (error as Error).message + inspect(error) + JSON.stringify(error),
    ).not.toContain(planted);
    return;
  }
  throw Error("Expected " + code);
}
export function leaseContract(factory: LeaseFactory): void {
  const secret: Parameters<LeaseFactory>[0] = {
    use: (fn) => fn(new Uint8Array([1])),
  };
  const clock = { now: () => 1, monotonic: () => 1 };
  const policy = { deviceId: req.deviceId, digests: new Set([req.digest]) };
  test("approved digest must itself be a string", () => {
    const digest = [req.digest] as unknown as string;
    const port = factory(
      secret,
      { ...policy, digests: new Set([digest]) },
      () => req,
      clock,
    );
    refuses(() => port.lease({ ...req, digest }), mismatch);
  }, 5000);
  test("factory refuses blank and non-string device ids", () => {
    for (const deviceId of [" ", 1 as unknown as string])
      refuses(
        () => factory(secret, { ...policy, deviceId }, () => req, clock),
        approval,
      );
  }, 5000);
  const fault = (): never => {
    throw Error(planted);
  };
  test("throwing clock permanently expires every lease", () => {
    let broken = false;
    const port = factory(secret, policy, () => req, {
      ...clock,
      now: () => (broken ? fault() : 1),
    });
    const one = port.lease(req),
      two = port.lease(req);
    broken = true;
    refuses(() => one.use(Boolean), expired);
    broken = false;
    for (const lease of [one, two]) refuses(() => lease.use(Boolean), expired);
  }, 5000);
  test("throwing identity provider requires approval", () => {
    const lease = factory(secret, policy, fault, clock).lease(req);
    refuses(() => lease.use(Boolean), approval);
  }, 5000);
  test("missing request requires approval", () => {
    refuses(() => setup().port.lease(null!), approval);
  }, 5000);
  function setup(seconds = 300) {
    const clock = { wall: 1000, mono: 1000 };
    const identity: Binding = { ...req };
    const approved = new Set([
      req.digest,
      "bad",
      req.digest + "a",
      req.digest.slice(1),
      req.digest.toUpperCase(),
      "g".repeat(64),
    ]);
    const port = factory(
      { use: (fn) => fn(new TextEncoder().encode(planted)) },
      { deviceId: req.deviceId, digests: approved },
      () => identity,
      { now: () => clock.wall, monotonic: () => clock.mono },
    );
    const lease = port.lease({ ...req, seconds });
    return {
      port,
      lease,
      clock,
      identity,
      approved,
      use: () =>
        lease.use((bytes) => new TextDecoder().decode(bytes) === planted),
    };
  }
  test("policy requires approved lowercase hex digest and authorised text device", () => {
    const { port, approved } = setup();
    approved.add("b".repeat(64));
    for (const digest of [
      "b".repeat(64),
      "bad",
      req.digest + "a",
      req.digest.slice(1),
      req.digest.toUpperCase(),
      "g".repeat(64),
      [req.digest] as unknown as string,
    ])
      refuses(() => port.lease({ ...req, digest }), mismatch);
    for (const deviceId of ["b", "", " ", 1 as unknown as string])
      refuses(() => port.lease({ ...req, deviceId }), approval);
  }, 5000);
  test("trusted device and digest checked on every use", () => {
    const { identity, use } = setup();
    expect(use()).toBeTrue();
    Object.assign(identity, { deviceId: "b" });
    refuses(use, approval);
    Object.assign(identity, { deviceId: "a", digest: "b".repeat(64) });
    refuses(use, mismatch);
  }, 5000);
  test("frozen lease and port revoke only one and close all", () => {
    const { port, lease, use } = setup();
    const other = port.lease(req);
    expect(Object.isFrozen(port) && Object.isFrozen(lease)).toBeTrue();
    port.revoke(lease.id);
    refuses(use, expired);
    expect(other.use(Boolean)).toBeTrue();
    port.close();
    refuses(() => other.use(Boolean), expired);
    refuses(() => port.lease(req), approval);
    expect(
      inspect([port, lease]) + JSON.stringify([port, lease]),
    ).not.toContain(planted);
  }, 5000);
  for (const key of ["mono", "wall"] as const) {
    for (const seconds of [300, 900])
      test(
        key + " exact expiry including sleep " + seconds,
        () => {
          const { use, clock } = setup(seconds);
          clock[key] += seconds * 1000 - 1;
          expect(use()).toBeTrue();
          clock[key]++;
          refuses(use, expired);
        },
        5000,
      );
    for (const bad of [NaN, Infinity, 1019])
      test(
        key + " invalidates permanently " + bad,
        () => {
          const { use, clock } = setup();
          clock[key] = 1020;
          use();
          clock[key] = bad;
          refuses(use, expired);
          clock[key] = 1021;
          refuses(use, expired);
        },
        5000,
      );
  }
  test("limits and unsupported levels", () => {
    const { port } = setup();
    for (const seconds of [299, 901, NaN, 300.5])
      refuses(() => port.lease({ ...req, seconds }), approval);
    refuses(() => port.lease({ ...req, level: 2 }), approval);
    refuses(() => port.lease({ ...req, level: 3 }), "SECRET_HOST_NOT_ALLOWED");
  }, 5000);
  for (const mode of ["throw", "reject", "thenable"])
    test(
      "consumer redaction and wipe " + mode,
      async () => {
        const { lease } = setup();
        let seen: Uint8Array | undefined;
        refuses(
          () =>
            lease.use((bytes) => {
              seen = bytes;
              const error = Error(new TextDecoder().decode(bytes));
              if (mode === "throw") throw error;
              if (mode === "thenable")
                return {
                  then: (_: unknown, reject: (e: Error) => void) =>
                    reject(error),
                };
              return Promise.reject(error);
            }),
          failed,
        );
        expect(seen?.every((x) => x === 0)).toBeTrue();
        expect(lease.use((x) => x).every((x) => x === 0)).toBeTrue();
        await Promise.resolve();
      },
      5000,
    );
}
