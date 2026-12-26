import { generateKeyPairSync, sign } from "node:crypto";
import { decideLease } from "../../../src/contract/lease.ts";
import { memoryLeases } from "../../../src/core/e2ee/lease.ts";
import { openMesh } from "../../../src/assembly/node-mesh.ts";
import {
  priorities,
  signMeshProof,
  type MeshChannel,
  type MeshTarget,
  type TransportAdapter,
} from "../../../src/ports/node-mesh.ts";
import type { LeaseHolder, LeaseRecord } from "../../../src/generated/types.ts";
import { createPrng, pick, randInt } from "./prng.ts";

interface CheckResult {
  readonly caseId: string;
  readonly pass: boolean;
  readonly seed: number;
  readonly runs: number;
  readonly failures: readonly string[];
  readonly metrics: Record<string, number>;
}

const holderA: LeaseHolder = {
  actor: { kind: "agent", id: "agent-a" },
  session: { id: "sess-a", device: "dev-a" },
};
const holderB: LeaseHolder = {
  actor: { kind: "agent", id: "agent-b" },
  session: { id: "sess-b", device: "dev-b" },
};

export function runClockSkewCase(seed = 20261226): CheckResult {
  const rng = createPrng(seed);
  const failures: string[] = [];
  let decideChecks = 0;
  let secretChecks = 0;

  for (let i = 0; i < 500; i++) {
    const baseMs = 1_760_000_000_000 + randInt(rng, 0, 1_000_000);
    const ttlMs = randInt(rng, 1_000, 60_000);
    const skewMs = randInt(rng, -120_000, 120_000);
    const current: LeaseRecord = {
      generation: randInt(rng, 1, 20),
      holder: holderA,
      acquiredAt: new Date(baseMs).toISOString(),
      expiresAt: new Date(baseMs + ttlMs).toISOString(),
    };
    const nowMs = baseMs + skewMs;
    const isExpired = nowMs >= baseMs + ttlMs;

    const heldA = decideLease(current, {
      mode: "held",
      subject: "issue-1",
      holder: holderA,
      generation: current.generation,
      nowMs,
    });
    decideChecks++;
    if (isExpired && (heldA.ok || heldA.error.code !== "LEASE_EXPIRED")) {
      failures.push(`iter ${i}: expected LEASE_EXPIRED for expired holderA at skew=${skewMs}`);
    }
    if (!isExpired && (!heldA.ok || heldA.generation !== current.generation)) {
      failures.push(`iter ${i}: expected live holderA at skew=${skewMs}`);
    }

    const acquireB = decideLease(current, {
      mode: "acquire",
      subject: "issue-1",
      holder: holderB,
      nowMs,
    });
    decideChecks++;
    if (isExpired) {
      if (
        !acquireB.ok ||
        acquireB.kind !== "acquired" ||
        acquireB.generation !== current.generation + 1 ||
        !acquireB.reacquired
      ) {
        failures.push(`iter ${i}: expected reacquisition by B at skew=${skewMs}`);
      } else {
        const oldAAfterTakeover = decideLease(
          {
            generation: acquireB.generation,
            holder: holderB,
            acquiredAt: new Date(nowMs).toISOString(),
            expiresAt: new Date(nowMs + ttlMs).toISOString(),
          },
          {
            mode: "held",
            subject: "issue-1",
            holder: holderA,
            generation: current.generation,
            nowMs: nowMs + 1,
          },
        );
        decideChecks++;
        if (oldAAfterTakeover.ok || oldAAfterTakeover.error.code !== "LEASE_STALE") {
          failures.push(`iter ${i}: old holder A should get LEASE_STALE after takeover`);
        }
      }
    } else if (acquireB.ok || acquireB.error.code !== "LEASE_HELD") {
      failures.push(`iter ${i}: expected LEASE_HELD for B while live at skew=${skewMs}`);
    }

    const wrongGen = decideLease(current, {
      mode: "held",
      subject: "issue-1",
      holder: holderA,
      generation: current.generation + 1,
      nowMs,
    });
    decideChecks++;
    if (wrongGen.ok || wrongGen.error.code !== "LEASE_STALE") {
      failures.push(`iter ${i}: expected LEASE_STALE for wrong generation`);
    }
  }

  for (let i = 0; i < 100; i++) {
    let wall = 1_760_000_000_000;
    let mono = 10_000;
    const digest = "a".repeat(64);
    const factory = memoryLeases(
      { use: (fn) => fn(new Uint8Array([1, 2, 3])) },
      { deviceId: "dev-1", digests: [digest] },
      () => ({ deviceId: "dev-1", digest }),
      { now: () => wall, monotonic: () => mono },
    );
    const lease = factory.lease({ level: 1, seconds: 300, digest, deviceId: "dev-1" });
    const scenario = i % 4;
    if (scenario === 0) wall -= 1;
    else if (scenario === 1) mono -= 1;
    else if (scenario === 2) wall += 300_000;
    else wall = Number.NaN;
    let threwCode = "";
    try {
      lease.use((b) => b.length);
    } catch (error) {
      threwCode =
        typeof error === "object" &&
        error !== null &&
        "error" in error &&
        typeof (error as { error?: { code?: unknown } }).error?.code === "string"
          ? String((error as { error: { code: string } }).error.code)
          : "OTHER";
    }
    secretChecks++;
    if (threwCode !== "SECRET_LEASE_EXPIRED") {
      failures.push(`secret iter ${i} scenario ${scenario}: expected SECRET_LEASE_EXPIRED, got ${threwCode}`);
    }
    wall = 1_760_000_000_000 + 500;
    mono = 10_500;
    let reusedCode = "";
    try {
      lease.use((b) => b.length);
    } catch (error) {
      reusedCode =
        typeof error === "object" &&
        error !== null &&
        "error" in error &&
        typeof (error as { error?: { code?: unknown } }).error?.code === "string"
          ? String((error as { error: { code: string } }).error.code)
          : "OTHER";
    }
    secretChecks++;
    if (reusedCode !== "SECRET_LEASE_EXPIRED") {
      failures.push(`secret iter ${i}: expired lease resurrected after clock stabilized`);
    }
  }

  return {
    caseId: "B3-clock-skew",
    pass: failures.length === 0,
    seed,
    runs: decideChecks + secretChecks,
    failures: failures.slice(0, 20),
    metrics: { decideChecks, secretChecks, failureCount: failures.length },
  };
}

const routeKinds = Object.keys(priorities) as (keyof typeof priorities)[];

export async function runMeshStressCase(seed = 20261227): Promise<CheckResult> {
  const rng = createPrng(seed);
  const failures: string[] = [];
  let credentialLeaks = 0;
  let identityRefusals = 0;
  let unreachableCount = 0;
  let fallbackSuccesses = 0;
  let totalRuns = 0;

  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const { privateKey: wrongPrivateKey } = generateKeyPairSync("ed25519");
  const ecPair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });

  const faults = [
    "valid",
    "wrong-key",
    "wrong-role",
    "plaintext",
    "blank-binding",
    "cross-binding",
    "malformed-sig",
    "slow-proof",
    "replay-sig",
    "non-ed25519",
  ] as const;

  const savedSig = signMeshProof(
    { binding: "previous-session" },
    "worker",
    privateKey,
    new Uint8Array(32).fill(7),
  );

  for (let i = 0; i < 200; i++) {
    totalRuns++;
    const fault = pick(rng, faults);
    const shuffled = [...routeKinds]
      .map((kind) => ({ kind, key: rng() }))
      .sort((a, b) => a.key - b.key)
      .slice(0, randInt(rng, 2, 5))
      .map((x) => x.kind);

    const expectedOrder = [...shuffled].sort((a, b) => priorities[a] - priorities[b]);
    const failingPrefixCount =
      fault === "valid" ? randInt(rng, 0, expectedOrder.length - 1) : 0;

    let closeCount = 0;
    let credentialCount = 0;
    const connectedKinds: string[] = [];
    const routes: TransportAdapter[] = shuffled.map((kind) => {
      const rank = expectedOrder.indexOf(kind);
      const shouldFailTransport = fault === "valid" && rank < failingPrefixCount;
      const failKind = randInt(rng, 0, 3);
      return {
        kind,
        probe: async () => {
          if (shouldFailTransport && failKind === 0) return false;
          if (shouldFailTransport && failKind === 1) throw new Error("probe err");
          if (shouldFailTransport && failKind === 2) {
            await Bun.sleep(90);
            return true;
          }
          return true;
        },
        connect: async () => {
          if (shouldFailTransport && failKind === 3) {
            throw new Error("connect err");
          }
          connectedKinds.push(kind);
          const channel: MeshChannel = {
            encrypted: fault !== "plaintext",
            binding: fault === "blank-binding" ? "   " : `sess-${i}-${kind}`,
            prove: async (nonce) => {
              if (fault === "wrong-key")
                return signMeshProof(channel, "worker", wrongPrivateKey, nonce);
              if (fault === "wrong-role")
                return signMeshProof(channel, "hub", privateKey, nonce);
              if (fault === "cross-binding")
                return signMeshProof({ binding: "other" }, "worker", privateKey, nonce);
              if (fault === "malformed-sig") return new Uint8Array(63);
              if (fault === "slow-proof") {
                await Bun.sleep(80);
                return signMeshProof(channel, "worker", privateKey, nonce);
              }
              if (fault === "replay-sig") return savedSig;
              if (fault === "non-ed25519") {
                return sign(null, nonce, {
                  key: ecPair.privateKey,
                  dsaEncoding: "ieee-p1363",
                });
              }
              return signMeshProof(channel, "worker", privateKey, nonce);
            },
            close: () => {
              closeCount++;
            },
          };
          return channel;
        },
      };
    });

    const target: MeshTarget =
      fault === "non-ed25519"
        ? { role: "worker", publicKey: ecPair.publicKey }
        : { role: "worker", publicKey };

    let errorCode: string | undefined;
    let errorRetry: string | undefined;
    try {
      await openMesh(
        target,
        routes,
        new AbortController().signal,
        () => {
          credentialCount++;
        },
        35,
      );
    } catch (error) {
      if (typeof error === "object" && error !== null && "error" in error) {
        const err = (error as { error: { code?: string; retry?: string } }).error;
        errorCode = err.code;
        errorRetry = err.retry;
      } else {
        errorCode = "UNKNOWN";
      }
    }

    if (fault === "valid") {
      if (errorCode === undefined) {
        fallbackSuccesses++;
        if (credentialCount !== 1 || closeCount !== 1) {
          failures.push(`run ${i}: valid route cred=${credentialCount} close=${closeCount}`);
        }
        const chosen = connectedKinds[0];
        if (chosen !== expectedOrder[failingPrefixCount]) {
          failures.push(`run ${i}: expected ${expectedOrder[failingPrefixCount]} got ${chosen}`);
        }
      } else if (errorCode === "TRANSPORT_UNREACHABLE") {
        unreachableCount++;
        if (credentialCount !== 0) {
          credentialLeaks++;
          failures.push(`run ${i}: credential leaked on unreachable`);
        }
      } else {
        failures.push(`run ${i}: unexpected error ${errorCode} on valid`);
      }
    } else {
      if (credentialCount > 0) {
        credentialLeaks++;
        failures.push(`run ${i}: CREDENTIAL LEAK on fault=${fault}`);
      }
      if (errorCode !== "PEER_IDENTITY_MISMATCH" || errorRetry !== "never") {
        failures.push(`run ${i}: fault=${fault} got ${errorCode}/${errorRetry}`);
      } else {
        identityRefusals++;
      }
      if (fault !== "non-ed25519" && connectedKinds.length !== 1) {
        failures.push(`run ${i}: fault=${fault} did not stop fallback: ${connectedKinds.join(",")}`);
      }
      if (connectedKinds.length > 0 && closeCount !== connectedKinds.length) {
        failures.push(`run ${i}: fault=${fault} leaked open channel (${closeCount}/${connectedKinds.length})`);
      }
    }
  }

  return {
    caseId: "E-node-mesh",
    pass: failures.length === 0 && credentialLeaks === 0,
    seed,
    runs: totalRuns,
    failures: failures.slice(0, 20),
    metrics: {
      totalRuns,
      credentialLeaks,
      identityRefusals,
      fallbackSuccesses,
      unreachableCount,
      failureCount: failures.length,
    },
  };
}

if (import.meta.main) {
  const b3 = runClockSkewCase();
  const e = await runMeshStressCase();
  process.stdout.write(`${JSON.stringify({ b3, e }, null, 2)}\n`);
  if (!b3.pass || !e.pass) process.exit(1);
}
