import { Buffer } from "node:buffer";
import { createPublicKey, verify, type KeyObject } from "node:crypto";
import { ForgeFailure } from "../../contract/failure.ts";
import { canonicalJson } from "../config/pointer.ts";
import { validateTeamPolicy } from "../../generated/validators.ts";
import type { TeamPolicy } from "../../generated/types.ts";

export const TEAM_POLICY_DOMAIN = "forge/team-policy/v1";
export const TEAM_POLICY_SCHEMA_VERSION = "forge.team-policy/1";
export const HARD_POLICY_DENY = "HARD_POLICY_DENY";
export const INPUT_INVALID = "INPUT_INVALID";
const UNMET = "POLICY_QUORUM_UNMET";
const DENIED = "POLICY_ROLE_DENIED";
const SPKI = Buffer.from("302a300506032b6570032100", "hex");
const ROLES = ["owner", "admin", "member", "agent", "viewer"] as const;
const okInt = (n: number, min = 1) => Number.isSafeInteger(n) && n >= min;
const over = (u: number, d: number, m: number) => u > m || d > m - u;
const isList = (v: unknown) => Array.isArray(v) && v.length >= 2;
const bodyOf = ({
  signatures: _s,
  ...rest
}: Omit<TeamPolicy, "signatures"> & { signatures?: unknown }) => rest;

export type TeamPolicyRole = (typeof ROLES)[number];
export type TeamPolicyAnchor = TeamPolicy["quorum"];
export type VerifyTeamPolicyOptions = {
  readonly previousPolicy?: TeamPolicy;
  readonly pinnedAnchor?: TeamPolicyAnchor;
  readonly recoveryKey?: string;
  readonly recoveryProof?: unknown;
};
export type TeamPolicyRequest = {
  readonly role: TeamPolicyRole;
  readonly action: string;
  readonly boundary?: "stateEnrollment" | "remoteExecution";
  readonly deviceApproved?: boolean;
  readonly quota?: {
    readonly namespace: string;
    readonly usedBytes: number;
    readonly deltaBytes: number;
    readonly usedRecords: number;
    readonly deltaRecords: number;
    readonly dailyWrites: number;
  };
};
export type TeamPolicyDecision = {
  readonly decision: "allow" | "deny";
  readonly mode: TeamPolicy["enforcement"];
  readonly wouldDeny?: boolean;
  readonly code?: string;
  readonly reason?: string;
};

type KeyEntry = readonly [string, KeyObject];
function fail(code: string, message: string): never {
  throw new ForgeFailure({ code, message, retry: "never" });
}
function b64(s: string, len?: number): Buffer {
  const b = Buffer.from(s, "base64url");
  if (b.toString("base64url") !== s || (len && b.length !== len))
    fail(INPUT_INVALID, "Bad base64url");
  return b;
}
function parseKey(raw: string): KeyEntry {
  let key: KeyObject;
  try {
    if (raw.includes("BEGIN PUBLIC KEY")) key = createPublicKey(raw);
    else {
      const b = /^[0-9a-f]{64}$/i.test(raw)
        ? Buffer.from(raw, "hex")
        : b64(raw);
      const der = b.length === 32 ? Buffer.concat([SPKI, b]) : b;
      key = createPublicKey({ key: der, format: "der", type: "spki" });
    }
  } catch (e) {
    if (e instanceof ForgeFailure) throw e;
    fail(INPUT_INVALID, "Bad Ed25519 key");
  }
  if (key.asymmetricKeyType !== "ed25519") fail(INPUT_INVALID, "Not Ed25519");
  return [key.export({ type: "spki", format: "der" }).toString("hex"), key];
}
function checkAnchor(a: TeamPolicyAnchor) {
  if (!okInt(a.threshold, 2) || !isList(a.adminKeys))
    fail(INPUT_INVALID, "Bad anchor");
  const ids = new Set<string>();
  const active = new Map<string, KeyEntry>();
  const fps = new Set<string>();
  for (const k of a.adminKeys) {
    const ok = typeof k.id === "string" && k.id !== "" && !ids.has(k.id);
    if (!ok || typeof k.active !== "boolean" || k.algorithm !== "ed25519")
      fail(INPUT_INVALID, "Bad key");
    ids.add(k.id);
    const e = parseKey(k.publicKeyPemOrRaw);
    if (k.active) {
      active.set(k.id, e);
      fps.add(e[0]);
    }
  }
  if (fps.size < a.threshold) fail(UNMET, "Few active keys");
  return active;
}
function parsePolicy(raw: unknown) {
  const res = validateTeamPolicy(raw);
  if (!res.ok) fail(INPUT_INVALID, "Schema invalid");
  const p = res.value;
  if (!okInt(p.epoch)) fail(INPUT_INVALID, "Bad epoch");
  for (const q of Object.values(p.quotas))
    if (!okInt(q.maxBytes) || !okInt(q.maxRecords) || !okInt(q.maxDailyWrites))
      fail(INPUT_INVALID, "Bad quota");
  return { policy: p, active: checkAnchor(p.quorum) };
}
export function teamPolicySigningPayload(
  u: Omit<TeamPolicy, "signatures">,
): Uint8Array {
  return Buffer.from(`${TEAM_POLICY_DOMAIN}\n${canonicalJson(bodyOf(u))}`);
}
export function verifyTeamPolicy(
  raw: unknown,
  opts: VerifyTeamPolicyOptions = {},
): TeamPolicy {
  if (opts.recoveryKey !== undefined || opts.recoveryProof !== undefined)
    fail("POLICY_RECOVERY_UNSUPPORTED", "Recovery unsupported");
  const hasPrev = opts.previousPolicy !== undefined;
  if (hasPrev === (opts.pinnedAnchor !== undefined))
    fail(hasPrev ? INPUT_INVALID : "POLICY_ANCHOR_REQUIRED", "One anchor");
  const { policy } = parsePolicy(raw);
  const prev = hasPrev ? parsePolicy(opts.previousPolicy) : undefined;
  const anchor = prev
    ? prev.policy.quorum
    : (opts.pinnedAnchor as TeamPolicyAnchor);
  const trusted = prev ? prev.active : checkAnchor(anchor);
  const body = bodyOf(policy);
  if (prev && policy.epoch < prev.policy.epoch)
    fail("POLICY_EPOCH_ROLLBACK", "Epoch rollback");
  const same =
    prev && canonicalJson(body) === canonicalJson(bodyOf(prev.policy));
  if (prev && policy.epoch === prev.policy.epoch && !same)
    fail("POLICY_EPOCH_CONFLICT", "Epoch conflict");
  if (prev && same) return prev.policy;
  const payload = teamPolicySigningPayload(body);
  const signers = new Set<string>();
  for (const s of policy.signatures) {
    const e = trusted.get(s.keyId);
    if (!e) continue;
    if (!verify(null, payload, e[1], b64(s.signature, 64)))
      fail("POLICY_SIGNATURE_INVALID", "Bad signature");
    signers.add(e[0]);
  }
  if (signers.size < anchor.threshold) fail(UNMET, "Quorum unmet");
  return policy;
}
export function evaluateTeamPolicy(
  policy: TeamPolicy | undefined,
  req: TeamPolicyRequest,
): TeamPolicyDecision {
  if (!policy || policy.enforcement === "off")
    return { decision: "allow", mode: "off" };
  const mode = policy.enforcement;
  const out = (c: string, r: string): TeamPolicyDecision =>
    mode === "audit"
      ? { decision: "allow", mode, wouldDeny: true, code: c, reason: r }
      : { decision: "deny", mode, code: c, reason: r };
  const { role: r, action: a, boundary: b, deviceApproved: ok, quota: q } = req;
  if (typeof a !== "string" || !a || !ROLES.includes(r))
    return out(INPUT_INVALID, "Bad request");
  const role = Object.hasOwn(policy.roles, r) ? policy.roles[r] : undefined;
  const { stateEnrollment: se, remoteExecution: re, quotas } = policy;
  let d: readonly [string, string] | undefined;
  if (!role || role.deny.includes(a) || !role.allow.includes(a))
    d = [DENIED, "Role denied"];
  if (b === "stateEnrollment" && !se.allowedRoles.includes(r))
    d ??= [DENIED, "No enroll"];
  if (b === "stateEnrollment" && se.requireDeviceApproval && ok !== true)
    d ??= ["POLICY_DEVICE_APPROVAL_REQUIRED", "Device approval"];
  if (b === "remoteExecution" && !re.enabled)
    d ??= ["POLICY_REMOTE_EXECUTION_DISABLED", "Remote off"];
  if (b === "remoteExecution" && !re.allowedRoles.includes(r))
    d ??= [DENIED, "No exec"];
  if (q) {
    const okQ = Object.entries(q).every(
      ([k, v]) => k === "namespace" || (typeof v === "number" && okInt(v, 0)),
    );
    const lim = Object.hasOwn(quotas, q.namespace) ? quotas[q.namespace] : null;
    if (!okQ) d ??= [INPUT_INVALID, "Bad quota"];
    else if (!lim) d ??= ["POLICY_QUOTA_UNKNOWN", "Unknown namespace"];
    else if (
      over(q.usedBytes, q.deltaBytes, lim.maxBytes) ||
      over(q.usedRecords, q.deltaRecords, lim.maxRecords) ||
      q.dailyWrites >= lim.maxDailyWrites
    )
      d ??= ["POLICY_QUOTA_EXCEEDED", "Quota exceeded"];
  }
  if (policy.hardDeny.includes(a)) return out(HARD_POLICY_DENY, "Hard-denied");
  if (d) return out(d[0], d[1]);
  const res: TeamPolicyDecision = { decision: "allow", mode };
  return mode === "audit" ? { ...res, wouldDeny: false } : res;
}
