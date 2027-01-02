// The bounds every lease acquisition shares, the raw claim route and the typed issue.claim alike: a
// ttl is a positive safe integer, at most 24 hours, and never past the token's own expiry.
import { ForgeFailure } from "../../src/contract/failure.ts";
import { fail } from "./issue-read.ts";

export const MAX_LEASE_MS = 24 * 60 * 60 * 1000;
export const TTL_EXCEEDS_TOKEN = "ttlMs would exceed the token expiry";

/** Throws INPUT_INVALID unless `ttlMs` fits the cap and, when the token has an expiry, ends by it. */
export function checkTtl(
  ttlMs: unknown,
  expiresAt?: number,
  now?: number,
): void {
  if (typeof ttlMs !== "number" || !Number.isSafeInteger(ttlMs) || ttlMs <= 0)
    throw fail("INPUT_INVALID", "ttlMs must be a positive safe integer");
  if (ttlMs > MAX_LEASE_MS)
    throw fail("INPUT_INVALID", "ttlMs is over 24 hours");
  if (expiresAt !== undefined && (now ?? Date.now()) + ttlMs > expiresAt)
    throw new ForgeFailure(
      { code: "INPUT_INVALID", message: TTL_EXCEEDS_TOKEN, retry: "never" },
      "claim.ttl_exceeds_token",
    );
}

export function checkReplayExpiry(expiry: string, expiresAt?: number): void {
  if (expiresAt !== undefined && Date.parse(expiry) > expiresAt)
    throw fail("INPUT_INVALID", "Lease exceeds the token expiry");
}
