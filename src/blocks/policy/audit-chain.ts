import { digestValue } from "../../core/config/pointer.ts";

export const GENESIS_AUDIT_HASH: string = "sha256:" + "0".repeat(64);
const fields = [
  "at",
  "actor",
  "role",
  "action",
  "resource",
  "decision",
  "mode",
  "policyDigest",
  "reason",
] as const;
type AuditEvent = Readonly<Record<(typeof fields)[number], string>>;
export type AuditEntry = AuditEvent & {
  readonly seq: number;
  readonly prevHash: string;
  readonly entryHash: string;
};

export function appendAuditEntry(
  prev: AuditEntry | undefined,
  event: AuditEvent,
): AuditEntry {
  const body = {
    ...event,
    seq: (prev?.seq ?? 0) + 1,
    prevHash: prev?.entryHash ?? GENESIS_AUDIT_HASH,
  };
  return Object.freeze({ ...body, entryHash: digestValue(body) });
}

type Result = {
  valid: boolean;
  count: number;
  headHash: string;
  firstBrokenSeq?: number;
  reason?: string;
};
export function verifyAuditChain(
  entries: readonly unknown[],
  previous?: Result,
): Result {
  if (previous && !previous.valid) return previous;
  let count = previous?.count ?? 0;
  let headHash = previous?.headHash ?? GENESIS_AUDIT_HASH;
  const broken = (reason: string) => ({
    valid: false,
    count,
    headHash,
    firstBrokenSeq: count + 1,
    reason,
  });
  for (const raw of entries) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      return broken("Invalid entry");
    const { entryHash, ...body } = raw as Record<string, unknown>;
    if (body.seq !== count + 1) return broken("Sequence gap");
    if (body.prevHash !== headHash) return broken("Broken link");
    if (
      Object.keys(body).length !== fields.length + 2 ||
      fields.some((k) => typeof body[k] !== "string")
    )
      return broken("Invalid payload");
    if (typeof entryHash !== "string" || digestValue(body) !== entryHash)
      return broken("Digest mismatch");
    headHash = entryHash;
    count++;
  }
  return { valid: true, count, headHash };
}
