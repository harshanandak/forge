import { expect, setDefaultTimeout, test } from "bun:test";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { Buffer } from "node:buffer";
import { ForgeFailure } from "../../../src/contract/failure.ts";
import {
  evaluateTeamPolicy,
  HARD_POLICY_DENY,
  INPUT_INVALID,
  teamPolicySigningPayload,
  TEAM_POLICY_SCHEMA_VERSION,
  verifyTeamPolicy,
  type TeamPolicyAnchor,
} from "../../../src/core/team-policy/index.ts";
import type { TeamPolicy } from "../../../src/generated/types.ts";

type TeamPolicyAdminKey = TeamPolicy["quorum"]["adminKeys"][number];

setDefaultTimeout(30_000);

interface Signer {
  readonly id: string;
  readonly publicKeyPemOrRaw: string;
  readonly privateKey: KeyObject;
  readonly key: TeamPolicyAdminKey;
}

function makeSigner(
  id: string,
  format: "pem" | "base64url" | "hex" = "pem",
  active = true,
): Signer {
  const pair = generateKeyPairSync("ed25519");
  const der = pair.publicKey.export({ type: "spki", format: "der" });
  const publicKeyPemOrRaw =
    format === "pem"
      ? pair.publicKey.export({ type: "spki", format: "pem" }).toString()
      : format === "hex"
        ? der.subarray(12).toString("hex")
        : der.subarray(12).toString("base64url");
  return {
    id,
    publicKeyPemOrRaw,
    privateKey: pair.privateKey,
    key: { id, algorithm: "ed25519", publicKeyPemOrRaw, active },
  };
}

function makeUnsigned(
  adminKeys: readonly TeamPolicyAdminKey[],
  overrides: Partial<Omit<TeamPolicy, "signatures">> = {},
): Omit<TeamPolicy, "signatures"> {
  return {
    schemaVersion: TEAM_POLICY_SCHEMA_VERSION,
    enforcement: "enforce",
    epoch: 1,
    quorum: { threshold: 2, adminKeys },
    recoveryKit: { keyCommitment: `sha256:${"a".repeat(64)}`, enabled: false },
    hardDeny: ["policy.bypass"],
    roles: {
      owner: {
        allow: ["state.enroll", "remote.exec", "policy.bypass"],
        deny: [],
      },
      admin: { allow: ["state.enroll", "remote.exec"], deny: [] },
      member: {
        allow: ["state.enroll", "remote.exec", "memory.write"],
        deny: [],
      },
      agent: { allow: ["memory.write"], deny: ["remote.exec"] },
      viewer: { allow: ["memory.read"], deny: [] },
    },
    stateEnrollment: {
      allowedRoles: ["owner", "admin", "member"],
      requireDeviceApproval: true,
    },
    remoteExecution: {
      allowedRoles: ["owner", "admin"],
      enabled: false,
    },
    quotas: {
      notes: { maxBytes: 1000, maxRecords: 10, maxDailyWrites: 5 },
    },
    ...overrides,
  };
}

function signPolicy(
  unsigned: Omit<TeamPolicy, "signatures">,
  signers: readonly Signer[],
): TeamPolicy {
  const payload = teamPolicySigningPayload(unsigned);
  return {
    ...unsigned,
    signatures: signers.map((signer) => ({
      keyId: signer.id,
      signature: Buffer.from(sign(null, payload, signer.privateKey)).toString(
        "base64url",
      ),
    })),
  };
}

function expectFailureCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ForgeFailure);
    expect((error as ForgeFailure).error.code).toBe(code);
    return;
  }
  throw new Error(`Expected ForgeFailure with code ${code}`);
}

test("verifyTeamPolicy accepts a policy signed by at least two distinct active admin Ed25519 keys", () => {
  const s1 = makeSigner("admin-1", "pem");
  const s2 = makeSigner("admin-2", "base64url");
  const s3 = makeSigner("admin-3", "hex");
  const anchor: TeamPolicyAnchor = {
    threshold: 2,
    adminKeys: [s1.key, s2.key, s3.key],
  };
  const policy = signPolicy(makeUnsigned(anchor.adminKeys), [s1, s3]);
  const verified = verifyTeamPolicy(policy, { pinnedAnchor: anchor });
  expect(verified.epoch).toBe(1);
  expect(verified.quorum.threshold).toBe(2);
});

test("verifyTeamPolicy refuses a self-consistent policy signed only by its own new keys and missing anchor", () => {
  const trusted1 = makeSigner("trusted-1");
  const trusted2 = makeSigner("trusted-2");
  const attacker1 = makeSigner("attacker-1");
  const attacker2 = makeSigner("attacker-2");
  const forged = signPolicy(makeUnsigned([attacker1.key, attacker2.key]), [
    attacker1,
    attacker2,
  ]);
  const pinnedAnchor: TeamPolicyAnchor = {
    threshold: 2,
    adminKeys: [trusted1.key, trusted2.key],
  };
  expectFailureCode(() => verifyTeamPolicy(forged), "POLICY_ANCHOR_REQUIRED");
  expectFailureCode(
    () => verifyTeamPolicy(forged, { pinnedAnchor }),
    "POLICY_QUORUM_UNMET",
  );
  expectFailureCode(
    () =>
      verifyTeamPolicy(forged, {
        pinnedAnchor,
        previousPolicy: signPolicy(makeUnsigned(pinnedAnchor.adminKeys), [
          trusted1,
          trusted2,
        ]),
      }),
    INPUT_INVALID,
  );
});

test("verifyTeamPolicy refuses threshold below 2, duplicate signer reuse, unknown fields, and revoked admin keys", () => {
  const s1 = makeSigner("admin-1");
  const s2 = makeSigner("admin-2");
  const anchor: TeamPolicyAnchor = {
    threshold: 2,
    adminKeys: [s1.key, s2.key],
  };
  const base = makeUnsigned(anchor.adminKeys);
  expectFailureCode(
    () =>
      verifyTeamPolicy(
        signPolicy(
          { ...base, quorum: { threshold: 1, adminKeys: [s1.key, s2.key] } },
          [s1, s2],
        ),
        { pinnedAnchor: anchor },
      ),
    INPUT_INVALID,
  );
  expectFailureCode(
    () =>
      verifyTeamPolicy(signPolicy(base, [s1, s1]), { pinnedAnchor: anchor }),
    "POLICY_QUORUM_UNMET",
  );
  expectFailureCode(
    () =>
      verifyTeamPolicy(
        { ...signPolicy(base, [s1, s2]), extraField: true },
        { pinnedAnchor: anchor },
      ),
    INPUT_INVALID,
  );
  const revokedAnchor: TeamPolicyAnchor = {
    threshold: 2,
    adminKeys: [s1.key, { ...s2.key, active: false }],
  };
  expectFailureCode(
    () =>
      verifyTeamPolicy(signPolicy(base, [s1, s2]), {
        pinnedAnchor: revokedAnchor,
      }),
    "POLICY_QUORUM_UNMET",
  );
  const s3 = makeSigner("admin-3");
  const partiallyRevokedAnchor: TeamPolicyAnchor = {
    threshold: 2,
    adminKeys: [s1.key, { ...s2.key, active: false }, s3.key],
  };
  expectFailureCode(
    () =>
      verifyTeamPolicy(signPolicy(base, [s1, s2]), {
        pinnedAnchor: partiallyRevokedAnchor,
      }),
    "POLICY_QUORUM_UNMET",
  );
});

test("verifyTeamPolicy counts two key ids sharing the same public key as one signer", () => {
  const s1 = makeSigner("admin-1", "pem");
  const s1Alias: Signer = {
    ...s1,
    id: "admin-1-alias",
    publicKeyPemOrRaw: Buffer.from(
      s1.key.publicKeyPemOrRaw.replace(
        /-----BEGIN PUBLIC KEY-----|-----END PUBLIC KEY-----|\s+/g,
        "",
      ),
      "base64",
    )
      .subarray(12)
      .toString("hex"),
    key: {
      id: "admin-1-alias",
      algorithm: "ed25519",
      publicKeyPemOrRaw: Buffer.from(
        s1.key.publicKeyPemOrRaw.replace(
          /-----BEGIN PUBLIC KEY-----|-----END PUBLIC KEY-----|\s+/g,
          "",
        ),
        "base64",
      )
        .subarray(12)
        .toString("hex"),
      active: true,
    },
  };
  const s2 = makeSigner("admin-2", "base64url");
  const aliasOnlyAnchor: TeamPolicyAnchor = {
    threshold: 2,
    adminKeys: [s1.key, s1Alias.key],
  };
  expectFailureCode(
    () =>
      verifyTeamPolicy(
        signPolicy(makeUnsigned([s1.key, s1Alias.key]), [s1, s1Alias]),
        {
          pinnedAnchor: aliasOnlyAnchor,
        },
      ),
    "POLICY_QUORUM_UNMET",
  );
  const mixedAnchor: TeamPolicyAnchor = {
    threshold: 2,
    adminKeys: [s1.key, s1Alias.key, s2.key],
  };
  expectFailureCode(
    () =>
      verifyTeamPolicy(
        signPolicy(makeUnsigned(mixedAnchor.adminKeys), [s1, s1Alias]),
        {
          pinnedAnchor: mixedAnchor,
        },
      ),
    "POLICY_QUORUM_UNMET",
  );
  const valid = verifyTeamPolicy(
    signPolicy(makeUnsigned(mixedAnchor.adminKeys), [s1, s2]),
    { pinnedAnchor: mixedAnchor },
  );
  expect(valid.epoch).toBe(1);
});

test("verifyTeamPolicy refuses epoch rollback and content change at same epoch, allows identical content at same epoch, and refuses recovery use", () => {
  const s1 = makeSigner("admin-1");
  const s2 = makeSigner("admin-2");
  const keys = [s1.key, s2.key];
  const epoch2 = signPolicy(makeUnsigned(keys, { epoch: 2 }), [s1, s2]);
  const prev = verifyTeamPolicy(epoch2, {
    pinnedAnchor: { threshold: 2, adminKeys: keys },
  });
  expect(
    verifyTeamPolicy(signPolicy(makeUnsigned(keys, { epoch: 2 }), [s2, s1]), {
      previousPolicy: prev,
    }).epoch,
  ).toBe(2);
  expectFailureCode(
    () =>
      verifyTeamPolicy(signPolicy(makeUnsigned(keys, { epoch: 1 }), [s1, s2]), {
        previousPolicy: prev,
      }),
    "POLICY_EPOCH_ROLLBACK",
  );
  expectFailureCode(
    () =>
      verifyTeamPolicy(
        signPolicy(makeUnsigned(keys, { epoch: 2, enforcement: "audit" }), [
          s1,
          s2,
        ]),
        { previousPolicy: prev },
      ),
    "POLICY_EPOCH_CONFLICT",
  );
  expect(
    verifyTeamPolicy(
      signPolicy(makeUnsigned(keys, { epoch: 3, enforcement: "audit" }), [
        s1,
        s2,
      ]),
      { previousPolicy: prev },
    ).epoch,
  ).toBe(3);
  expectFailureCode(
    () =>
      verifyTeamPolicy(epoch2, {
        previousPolicy: prev,
        recoveryKey: "FRG1-AAAA",
      }),
    "POLICY_RECOVERY_UNSUPPORTED",
  );
  expectFailureCode(
    () =>
      verifyTeamPolicy(epoch2, {
        previousPolicy: prev,
        recoveryProof: { tag: "replayed" },
      }),
    "POLICY_RECOVERY_UNSUPPORTED",
  );
});

test("verifyTeamPolicy refuses a tampered signature claiming a trusted key id", () => {
  const s1 = makeSigner("admin-1");
  const s2 = makeSigner("admin-2");
  const attacker = makeSigner("admin-1");
  const anchor: TeamPolicyAnchor = {
    threshold: 2,
    adminKeys: [s1.key, s2.key],
  };
  const forged = signPolicy(makeUnsigned(anchor.adminKeys), [attacker, s2]);
  expectFailureCode(
    () => verifyTeamPolicy(forged, { pinnedAnchor: anchor }),
    "POLICY_SIGNATURE_INVALID",
  );
});

test("evaluateTeamPolicy returns allow in off mode and reports wouldDeny without blocking in audit mode", () => {
  const s1 = makeSigner("admin-1");
  const s2 = makeSigner("admin-2");
  const offPolicy = signPolicy(
    makeUnsigned([s1.key, s2.key], { enforcement: "off" }),
    [s1, s2],
  );
  expect(
    evaluateTeamPolicy(undefined, { role: "viewer", action: "policy.bypass" }),
  ).toEqual({
    decision: "allow",
    mode: "off",
  });
  expect(
    evaluateTeamPolicy(offPolicy, { role: "viewer", action: "policy.bypass" }),
  ).toEqual({
    decision: "allow",
    mode: "off",
  });
  const auditPolicy = signPolicy(
    makeUnsigned([s1.key, s2.key], { enforcement: "audit" }),
    [s1, s2],
  );
  expect(
    evaluateTeamPolicy(auditPolicy, { role: "viewer", action: "memory.read" }),
  ).toEqual({
    decision: "allow",
    mode: "audit",
    wouldDeny: false,
  });
  expect(
    evaluateTeamPolicy(auditPolicy, {
      role: "viewer",
      action: "policy.bypass",
    }),
  ).toMatchObject({
    decision: "allow",
    mode: "audit",
    wouldDeny: true,
    code: HARD_POLICY_DENY,
  });
});

test("evaluateTeamPolicy enforces immutable hardDeny last regardless of role", () => {
  const s1 = makeSigner("admin-1");
  const s2 = makeSigner("admin-2");
  const policy = signPolicy(makeUnsigned([s1.key, s2.key]), [s1, s2]);
  expect(
    evaluateTeamPolicy(policy, {
      role: "owner",
      action: "policy.bypass",
    }),
  ).toMatchObject({
    decision: "deny",
    mode: "enforce",
    code: HARD_POLICY_DENY,
  });
});

test("evaluateTeamPolicy enforces per-namespace byte, record, and daily write quotas fail-closed", () => {
  const s1 = makeSigner("admin-1");
  const s2 = makeSigner("admin-2");
  const policy = signPolicy(makeUnsigned([s1.key, s2.key]), [s1, s2]);
  expect(
    evaluateTeamPolicy(policy, {
      role: "member",
      action: "memory.write",
      quota: {
        namespace: "notes",
        usedBytes: 500,
        deltaBytes: 500,
        usedRecords: 9,
        deltaRecords: 1,
        dailyWrites: 4,
      },
    }),
  ).toEqual({ decision: "allow", mode: "enforce" });
  expect(
    evaluateTeamPolicy(policy, {
      role: "member",
      action: "memory.write",
      quota: {
        namespace: "notes",
        usedBytes: 500,
        deltaBytes: 501,
        usedRecords: 1,
        deltaRecords: 1,
        dailyWrites: 0,
      },
    }),
  ).toMatchObject({
    decision: "deny",
    mode: "enforce",
    code: "POLICY_QUOTA_EXCEEDED",
  });
  expect(
    evaluateTeamPolicy(policy, {
      role: "member",
      action: "memory.write",
      quota: {
        namespace: "notes",
        usedBytes: 0,
        deltaBytes: 1,
        usedRecords: 10,
        deltaRecords: 1,
        dailyWrites: 0,
      },
    }),
  ).toMatchObject({
    decision: "deny",
    mode: "enforce",
    code: "POLICY_QUOTA_EXCEEDED",
  });
  expect(
    evaluateTeamPolicy(policy, {
      role: "member",
      action: "memory.write",
      quota: {
        namespace: "notes",
        usedBytes: 0,
        deltaBytes: 1,
        usedRecords: 0,
        deltaRecords: 1,
        dailyWrites: 5,
      },
    }),
  ).toMatchObject({
    decision: "deny",
    mode: "enforce",
    code: "POLICY_QUOTA_EXCEEDED",
  });
  for (const badDelta of [-1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
    expect(
      evaluateTeamPolicy(policy, {
        role: "member",
        action: "memory.write",
        quota: {
          namespace: "notes",
          usedBytes: 0,
          deltaBytes: badDelta,
          usedRecords: 0,
          deltaRecords: 0,
          dailyWrites: 0,
        },
      }),
    ).toMatchObject({ decision: "deny", mode: "enforce", code: INPUT_INVALID });
  }
  expect(
    evaluateTeamPolicy(policy, {
      role: "member",
      action: "memory.write",
      quota: {
        namespace: "constructor",
        usedBytes: 0,
        deltaBytes: 1,
        usedRecords: 0,
        deltaRecords: 1,
        dailyWrites: 0,
      },
    }),
  ).toMatchObject({
    decision: "deny",
    mode: "enforce",
    code: "POLICY_QUOTA_UNKNOWN",
  });
});

test("evaluateTeamPolicy keeps stateEnrollment strictly separate from remoteExecution", () => {
  const s1 = makeSigner("admin-1");
  const s2 = makeSigner("admin-2");
  const policy = signPolicy(
    makeUnsigned([s1.key, s2.key], {
      remoteExecution: { allowedRoles: ["owner"], enabled: true },
    }),
    [s1, s2],
  );
  expect(
    evaluateTeamPolicy(policy, {
      role: "member",
      action: "state.enroll",
      boundary: "stateEnrollment",
      deviceApproved: true,
    }),
  ).toEqual({ decision: "allow", mode: "enforce" });
  expect(
    evaluateTeamPolicy(policy, {
      role: "member",
      action: "state.enroll",
      boundary: "stateEnrollment",
      deviceApproved: false,
    }),
  ).toMatchObject({
    decision: "deny",
    mode: "enforce",
    code: "POLICY_DEVICE_APPROVAL_REQUIRED",
  });
  expect(
    evaluateTeamPolicy(policy, {
      role: "member",
      action: "remote.exec",
      boundary: "remoteExecution",
    }),
  ).toMatchObject({
    decision: "deny",
    mode: "enforce",
    code: "POLICY_ROLE_DENIED",
  });
  expect(
    evaluateTeamPolicy(policy, {
      role: "owner",
      action: "remote.exec",
      boundary: "remoteExecution",
    }),
  ).toEqual({ decision: "allow", mode: "enforce" });
  const disabled = signPolicy(makeUnsigned([s1.key, s2.key]), [s1, s2]);
  expect(
    evaluateTeamPolicy(disabled, {
      role: "owner",
      action: "remote.exec",
      boundary: "remoteExecution",
    }),
  ).toMatchObject({
    decision: "deny",
    mode: "enforce",
    code: "POLICY_REMOTE_EXECUTION_DISABLED",
  });
});

test("a policy that rotated the admin keys can be checked again after it is adopted", () => {
  const old = [makeSigner("admin-1"), makeSigner("admin-2")];
  const next = [makeSigner("admin-1"), makeSigner("admin-3")];
  const first = verifyTeamPolicy(
    signPolicy(makeUnsigned(old.map(({ key }) => key)), old),
    { pinnedAnchor: { threshold: 2, adminKeys: old.map(({ key }) => key) } },
  );
  const rotated = signPolicy(
    makeUnsigned(
      next.map(({ key }) => key),
      { epoch: 2 },
    ),
    old,
  );
  const adopted = verifyTeamPolicy(rotated, { previousPolicy: first });
  expect(verifyTeamPolicy(rotated, { previousPolicy: adopted })).toEqual(
    adopted,
  );
  const forged = {
    ...rotated,
    signatures: rotated.signatures.map(({ keyId }) => ({
      keyId,
      signature: Buffer.alloc(64).toString("base64url"),
    })),
  };
  expect(verifyTeamPolicy(forged, { previousPolicy: adopted })).toEqual(
    adopted,
  );
});

test("the signed bytes of a policy stay fixed", () => {
  const key = (id: string, byte: string): TeamPolicyAdminKey => ({
    id,
    algorithm: "ed25519",
    publicKeyPemOrRaw: byte.repeat(32),
    active: true,
  });
  const unsigned = {
    ...makeUnsigned([key("a", "01"), key("b", "02")]),
    hardDeny: ["policy.bypass"],
    roles: {
      viewer: { deny: [], allow: ["memory.read"] },
      owner: { allow: [], deny: [] },
      admin: { allow: [], deny: [] },
      member: { allow: [], deny: [] },
      agent: { allow: [], deny: [] },
    },
  };
  expect(Buffer.from(teamPolicySigningPayload(unsigned)).toString()).toBe(
    'forge/team-policy/v1\n{"enforcement":"enforce","epoch":1,"hardDeny":["policy.bypass"],"quorum":{"adminKeys":[{"active":true,"algorithm":"ed25519","id":"a","publicKeyPemOrRaw":"' +
      "01".repeat(32) +
      '"},{"active":true,"algorithm":"ed25519","id":"b","publicKeyPemOrRaw":"' +
      "02".repeat(32) +
      '"}],"threshold":2},"quotas":{"notes":{"maxBytes":1000,"maxDailyWrites":5,"maxRecords":10}},"recoveryKit":{"enabled":false,"keyCommitment":"sha256:' +
      "a".repeat(64) +
      '"},"remoteExecution":{"allowedRoles":["owner","admin"],"enabled":false},"roles":{"admin":{"allow":[],"deny":[]},"agent":{"allow":[],"deny":[]},"member":{"allow":[],"deny":[]},"owner":{"allow":[],"deny":[]},"viewer":{"allow":["memory.read"],"deny":[]}},"schemaVersion":"forge.team-policy/1","stateEnrollment":{"allowedRoles":["owner","admin","member"],"requireDeviceApproval":true}}',
  );
});

test("signing an already signed policy covers the same bytes", () => {
  const signers = [makeSigner("admin-1"), makeSigner("admin-2")];
  const unsigned = makeUnsigned(signers.map(({ key }) => key));
  expect(teamPolicySigningPayload(signPolicy(unsigned, signers))).toEqual(
    teamPolicySigningPayload(unsigned),
  );
});

test("lowering the threshold still needs the previous number of signers", () => {
  const signers = ["admin-1", "admin-2", "admin-3"].map((id) => makeSigner(id));
  const adminKeys = signers.map(({ key }) => key);
  const previousPolicy = verifyTeamPolicy(
    signPolicy(
      makeUnsigned(adminKeys, { quorum: { threshold: 3, adminKeys } }),
      signers,
    ),
    { pinnedAnchor: { threshold: 3, adminKeys } },
  );
  const next = makeUnsigned(adminKeys, { epoch: 2 });
  expectFailureCode(
    () =>
      verifyTeamPolicy(signPolicy(next, signers.slice(0, 2)), {
        previousPolicy,
      }),
    "POLICY_QUORUM_UNMET",
  );
  expect(
    verifyTeamPolicy(signPolicy(next, signers), { previousPolicy }).quorum
      .threshold,
  ).toBe(2);
});
