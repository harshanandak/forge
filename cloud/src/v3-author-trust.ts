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

const scans = new WeakMap<
  V3Image,
  { outcomes: number; proofs: AuthorProofs }
>();

function scanProofs(db: SqlDatabase, image: V3Image): AuthorProofs {
  const proofs = new Map<string, string | null>();
  for (const key of image.entries.outcome.keys()) {
    const outcome = readV3Value(db, image, "outcome", key)?.outcome;
    if (outcome?.status !== "ok" || outcome.scope?.family !== "command")
      continue;
    const principal = outcome.scope?.principal;
    if (typeof principal !== "string") continue;
    const result = outcome.result;
    if (!isObject(result) || typeof result.commentId !== "string") continue;
    if (proofs.has(result.commentId)) proofs.set(result.commentId, null);
    else proofs.set(result.commentId, principal);
  }
  return proofs;
}

export function commentAuthorProofs(
  db: SqlDatabase,
  image: V3Image,
  comments: readonly { commentId: unknown; updatedBy: unknown }[],
): AuthorProofs {
  const wanted = comments.filter((entry) => claimsOwner(entry.updatedBy));
  if (wanted.length === 0) return new Map();
  const outcomes = image.entries.outcome.size;
  const prior = scans.get(image);
  if (
    prior !== undefined &&
    (prior.outcomes === outcomes ||
      wanted.every((entry) => prior.proofs.has(String(entry.commentId))))
  )
    return prior.proofs;
  const proofs = scanProofs(db, image);
  scans.set(image, { outcomes, proofs });
  return proofs;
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
