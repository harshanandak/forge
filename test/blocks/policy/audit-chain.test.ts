import { expect, test, setDefaultTimeout } from "bun:test";
import {
  appendAuditEntry,
  GENESIS_AUDIT_HASH,
  verifyAuditChain,
} from "../../../src/blocks/policy/audit-chain.ts";

setDefaultTimeout(5000);
const event = {
  at: "2026-12-26T00:00:00Z",
  actor: "alice",
  role: "member",
  action: "read",
  resource: "notes",
  decision: "allow",
  mode: "audit",
  policyDigest: GENESIS_AUDIT_HASH,
  reason: "allowed",
};
const a = appendAuditEntry(undefined, event);
const b = appendAuditEntry(a, event);
const c = appendAuditEntry(b, event);

test("verifyAuditChain accepts an intact chain starting from the genesis hash", () => {
  expect(verifyAuditChain([])).toEqual({
    valid: true,
    count: 0,
    headHash: GENESIS_AUDIT_HASH,
  });
  expect(Object.isFrozen(a)).toBe(true);
  expect(a.prevHash).toBe(GENESIS_AUDIT_HASH);
  expect(verifyAuditChain([a, b, c])).toEqual({
    valid: true,
    count: 3,
    headHash: c.entryHash,
  });
});
test("verifyAuditChain detects any modified payload, reordered entry, deleted entry, or wrong prevHash", () => {
  for (const entries of [
    [a, { ...b, actor: "bob" }, c],
    [a, c, b],
    [a, c],
    [a, { ...b, prevHash: GENESIS_AUDIT_HASH }],
    [a, null],
    [a, { ...b, extra: true }],
    [a, { ...b, entryHash: c.entryHash }],
  ]) {
    expect(verifyAuditChain(entries)).toMatchObject({
      valid: false,
      firstBrokenSeq: 2,
      count: 1,
      headHash: a.entryHash,
    });
  }
  expect(verifyAuditChain([b])).toMatchObject({
    valid: false,
    firstBrokenSeq: 1,
  });
});
