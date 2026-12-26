import { ForgeFailure } from "../../contract/failure.ts";
import type {
  LeaseFactory,
  SecretLeasePort,
} from "../../ports/secret-lease.ts";
import { consumeCopy } from "./secret.ts";
const approval = "SECRET_APPROVAL_REQUIRED";
const expired = "SECRET_LEASE_EXPIRED";
const mismatch = "SECRET_DIGEST_MISMATCH";
function refuse(code: string): never {
  throw new ForgeFailure({
    code,
    message: "Secret lease refused",
    retry: "never",
  });
}
export const memoryLeases: LeaseFactory = (secret, policy, current, clock) => {
  const device = policy?.deviceId;
  if (typeof device !== "string" || !device.trim()) refuse(approval);
  const approved = new Set(policy.digests);
  const active = new Map<string, { wall: number; mono: number }>();
  let closed = false;
  let lastWall = -Infinity,
    lastMono = -Infinity;
  function time() {
    let wall: number, mono: number;
    try {
      wall = clock.now();
      mono = clock.monotonic();
    } catch {
      active.clear();
      refuse(expired);
    }
    if (
      !Number.isFinite(wall) ||
      !Number.isFinite(mono) ||
      wall < lastWall ||
      mono < lastMono
    ) {
      active.clear();
      refuse(expired);
    }
    lastWall = wall;
    lastMono = mono;
    for (const [id, end] of active)
      if (wall >= end.wall || mono >= end.mono) active.delete(id);
    return { wall, mono };
  }
  const port: SecretLeasePort = {
    lease(request) {
      if (closed || !request) refuse(approval);
      const { level, seconds, digest, deviceId } = request;
      if (level === 3) refuse("SECRET_HOST_NOT_ALLOWED");
      if (
        level !== 1 ||
        deviceId !== device ||
        !Number.isInteger(seconds) ||
        seconds < 300 ||
        seconds > 900
      )
        refuse(approval);
      if (
        typeof digest !== "string" ||
        !/^[a-f0-9]{64}$/.test(digest) ||
        !approved.has(digest)
      )
        refuse(mismatch);
      const id = crypto.randomUUID();
      const { wall, mono } = time();
      active.set(id, {
        wall: wall + seconds * 1000,
        mono: mono + seconds * 1000,
      });
      return Object.freeze({
        id,
        use<T>(consume: (bytes: Uint8Array) => T): T {
          time();
          if (!active.has(id)) refuse(expired);
          let identity;
          try {
            identity = current();
          } catch {
            refuse(approval);
          }
          if (identity?.deviceId !== device) refuse(approval);
          if (identity.digest !== digest) refuse(mismatch);
          try {
            return secret.use((bytes) => consumeCopy(bytes, consume));
          } catch {
            refuse("SECRET_CONSUMER_FAILED");
          }
        },
      });
    },
    revoke(id) {
      active.delete(id);
    },
    close() {
      closed = true;
      active.clear();
    },
  };
  return Object.freeze(port);
};
