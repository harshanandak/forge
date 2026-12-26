import type { SecretLeasePort } from "../../ports/secret-lease.ts";
import type { SecretValue } from "./secret.ts";
const approval = "SECRET_APPROVAL_REQUIRED";
const expired = "SECRET_LEASE_EXPIRED";
const mismatch = "SECRET_DIGEST_MISMATCH";
function refuse(code: string): never {
  throw Object.assign(new Error(code), { error: { code, retry: "never" } });
}
export function memoryLeases(
  secret: SecretValue,
  clock: () => number = () => performance.now(),
): SecretLeasePort {
  const active = new Map<string, number>();
  let last = -Infinity;
  function time() {
    const now = clock();
    if (!Number.isFinite(now) || now < last) {
      active.clear();
      refuse(expired);
    }
    last = now;
    for (const [id, end] of active) if (now >= end) active.delete(id);
    return now;
  }
  return {
    lease({ level, seconds, digest, deviceId }) {
      if (level === 3) refuse("SECRET_HOST_NOT_ALLOWED");
      if (
        level !== 1 ||
        !deviceId ||
        !Number.isInteger(seconds) ||
        seconds < 300 ||
        seconds > 900
      )
        refuse(approval);
      if (!/^[a-f0-9]{64}$/.test(digest)) refuse(mismatch);
      const id = crypto.randomUUID();
      active.set(id, time() + seconds * 1000);
      return {
        id,
        use(binding, consume) {
          time();
          if (!active.has(id)) refuse(expired);
          if (binding.deviceId !== deviceId) refuse(approval);
          if (binding.digest !== digest) refuse(mismatch);
          try {
            return secret.use(consume);
          } catch {
            refuse(approval);
          }
        },
      };
    },
    revoke(id) {
      active.delete(id);
    },
  };
}
