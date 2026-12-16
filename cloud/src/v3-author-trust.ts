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
const proofsByImage = new WeakMap<
  V3Image,
  { head: number; proofs: AuthorProofs }
>();

export function commentAuthorProofs(
  db: SqlDatabase,
  image: V3Image,
): AuthorProofs {
  const cached = proofsByImage.get(image);
  if (cached?.head === image.head) return cached.proofs;
  const proofs = new Map<string, string | null>();
  for (const key of image.entries.outcome.keys()) {
    const outcome = readV3Value(db, image, "outcome", key)?.outcome;
    if (outcome?.status !== "ok" || outcome.scope.family !== "command")
      continue;
    const result = outcome.result;
    if (!isObject(result) || typeof result.commentId !== "string") continue;
    if (proofs.has(result.commentId)) proofs.set(result.commentId, null);
    else proofs.set(result.commentId, outcome.scope.principal);
  }
  proofsByImage.set(image, { head: image.head, proofs });
  return proofs;
}

export function commentAuthorTrust(
  commentId: unknown,
  updatedBy: unknown,
  proofs: AuthorProofs,
): AuthorTrust {
  if (updatedBy === undefined) return "unknown";
  if (
    !isObject(updatedBy) ||
    updatedBy.kind !== "agent" ||
    typeof updatedBy.id !== "string" ||
    !updatedBy.id.startsWith("oauth-owner:")
  )
    return "claimed";
  const proof =
    typeof commentId === "string" ? proofs.get(commentId) : undefined;
  return proof === ownerProof(updatedBy.id) ? "member" : "claimed";
}
