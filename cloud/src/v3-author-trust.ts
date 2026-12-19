import { digestValue, isObject } from "../../src/core/config/pointer.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { readV3Value, type V3Image } from "./v3-store.ts";

export type AuthorTrust = "member" | "claimed" | "unknown";
export type AuthorProofs = ReadonlyMap<string, string | null>;

export const AUTHOR_TRUST_RANK: Readonly<Record<AuthorTrust, number>> = {
  unknown: 0,
  claimed: 1,
  member: 2,
};

const ownerProof = (id: string): string => digestValue(["owner", id, id]);

const claimsOwner = (updatedBy: unknown): updatedBy is { id: string } =>
  isObject(updatedBy) &&
  updatedBy.kind === "agent" &&
  typeof updatedBy.id === "string" &&
  updatedBy.id.startsWith("oauth-owner:");

interface ProofScan {
  head: number;
  readonly proofs: Map<string, string | null>;
  readonly seen: Map<string, unknown>;
}

const scans = new WeakMap<V3Image, ProofScan>();

function recordOutcomeProof(
  db: SqlDatabase,
  image: V3Image,
  key: string,
  proofs: Map<string, string | null>,
): void {
  const outcome = readV3Value(db, image, "outcome", key)?.outcome;
  if (outcome?.status !== "ok" || outcome.scope?.family !== "command") return;
  const principal = outcome.scope?.principal;
  if (typeof principal !== "string") return;
  const result = outcome.result;
  if (!isObject(result) || typeof result.commentId !== "string") return;
  if (proofs.has(result.commentId)) proofs.set(result.commentId, null);
  else proofs.set(result.commentId, principal);
}

function scanAllProofs(db: SqlDatabase, image: V3Image): ProofScan {
  const proofs = new Map<string, string | null>();
  const seen = new Map<string, unknown>();
  for (const [key, slot] of image.entries.outcome) {
    recordOutcomeProof(db, image, key, proofs);
    seen.set(key, slot);
  }
  return { head: image.head, proofs, seen };
}

function syncProofs(
  db: SqlDatabase,
  image: V3Image,
  prior: ProofScan | undefined,
): ProofScan {
  if (prior === undefined) return scanAllProofs(db, image);
  for (const [key, slot] of prior.seen)
    if (image.entries.outcome.get(key) !== slot)
      return scanAllProofs(db, image);
  for (const [key, slot] of image.entries.outcome) {
    if (prior.seen.get(key) === slot) continue;
    recordOutcomeProof(db, image, key, prior.proofs);
    prior.seen.set(key, slot);
  }
  prior.head = image.head;
  return prior;
}

export function commentAuthorProofs(
  db: SqlDatabase,
  image: V3Image,
  comments: readonly { commentId: unknown; updatedBy: unknown }[],
): AuthorProofs {
  const wanted = comments.filter((entry) => claimsOwner(entry.updatedBy));
  if (wanted.length === 0) return new Map();
  const prior = scans.get(image);
  if (prior !== undefined && prior.head === image.head) return prior.proofs;
  const next = syncProofs(db, image, prior);
  scans.set(image, next);
  return next.proofs;
}

export function commentAuthorTrust(
  commentId: unknown,
  updatedBy: unknown,
  proofs: AuthorProofs,
): AuthorTrust {
  if (updatedBy === undefined) return "unknown";
  if (!claimsOwner(updatedBy)) return "claimed";
  const proof =
    typeof commentId === "string" ? proofs.get(commentId) : undefined;
  return proof === ownerProof(updatedBy.id) ? "member" : "claimed";
}
