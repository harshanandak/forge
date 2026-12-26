import { expect, test, setDefaultTimeout } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import {
  existsSync,
  readdirSync,
  writeFileSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { teamPolicySigningPayload } from "../../../src/core/team-policy/index.ts";
import {
  appendAuditEntry,
  GENESIS_AUDIT_HASH,
} from "../../../src/blocks/policy/audit-chain.ts";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";

setDefaultTimeout(30000);
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "forge-t2-"));
  const device = join(root, "device");
  mkdirSync(join(root, ".forge"));
  writeFileSync(
    join(root, ".forge/config.yaml"),
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: { policy: { source: { builtin: "forge/policy" } } },
    }),
  );
  const cli = (args: string[]) => {
    const proc = spawnSync(
      "node",
      [resolve("dist/bin/forge.js"), ...args, "--json"],
      {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          FORGE_DEVICE_ROOT: device,
          FORGE_HOME: join(root, "home"),
        },
        timeout: 10000,
      },
    );
    expect(proc.error).toBeUndefined();
    return {
      exitCode: proc.status,
      envelope: JSON.parse(proc.stdout) as unknown,
    };
  };

  const file = join(root, "team.policy.json");
  const anchor = join(root, "anchor.json");
  const keys = ["a", "b"].map((id) => ({
    id,
    ...generateKeyPairSync("ed25519"),
  }));
  const quorum = {
    threshold: 2,
    adminKeys: keys.map(({ id, publicKey }) => ({
      id,
      algorithm: "ed25519" as const,
      active: true,
      publicKeyPemOrRaw: publicKey
        .export({ format: "pem", type: "spki" })
        .toString(),
    })),
  };
  const role = { allow: ["read", "delete"], deny: [] };
  const body = {
    schemaVersion: "forge.team-policy/1",
    epoch: 1,
    enforcement: "audit",
    quorum,
    recoveryKit: { enabled: false, keyCommitment: GENESIS_AUDIT_HASH },
    roles: {
      owner: role,
      admin: role,
      member: role,
      agent: role,
      viewer: role,
    },
    hardDeny: ["delete"],
    stateEnrollment: { allowedRoles: ["owner"], requireDeviceApproval: true },
    remoteExecution: { allowedRoles: ["owner"], enabled: false },
    quotas: { notes: { maxBytes: 10, maxRecords: 2, maxDailyWrites: 1 } },
  } as const;
  const payload = teamPolicySigningPayload(body);
  const policy = {
    ...body,
    signatures: keys.map(({ id, privateKey }) => ({
      keyId: id,
      signature: sign(null, payload, privateKey).toString("base64url"),
    })),
  };
  writeFileSync(file, JSON.stringify(policy));
  writeFileSync(anchor, JSON.stringify(quorum));
  return {
    root,
    device,
    cli,
    [Symbol.dispose]: () => rmSync(root, { recursive: true, force: true }),
    file,
    policy,
    args: ["policy", "team-verify", "--file", file, "--anchor", anchor],
  };
}

test("policy.team-verify validates a quorum-signed team.policy.json and dry-runs role, hard-deny, and quota checks read-only", () => {
  using f = fixture();
  const { cli } = f;
  expect(cli(f.args).envelope).toMatchObject({
    ok: true,
    result: { epoch: 1 },
  });
  const check = (action: string, ...extra: string[]) =>
    cli([
      ...f.args,
      "--check-role",
      "member",
      "--check-action",
      action,
      "--namespace",
      "notes",
      ...extra,
    ]).envelope;
  expect(check("read")).toMatchObject({
    result: { check: { wouldDeny: false } },
  });
  expect(check("write")).toMatchObject({
    result: { check: { code: "POLICY_ROLE_DENIED" } },
  });
  expect(check("delete")).toMatchObject({
    result: { check: { code: "HARD_POLICY_DENY" } },
  });
  expect(check("read", "--delta-bytes", "11")).toMatchObject({
    result: { check: { code: "POLICY_QUOTA_EXCEEDED" } },
  });
  expect(cli([...f.args, "--previous-epoch", "2"]).envelope).toMatchObject({
    ok: false,
    error: { code: "POLICY_EPOCH_ROLLBACK" },
  });
  expect(existsSync(join(f.root, "home"))).toBe(false);
  expect(existsSync(f.device)).toBe(false);
  expect(readdirSync(join(f.root, ".forge"))).toEqual(["config.yaml"]);
});
test("policy.team-verify refuses a single-signature or tampered team.policy.json", () => {
  using f = fixture();
  const { cli } = f;
  expect(cli(f.args.slice(0, 4)).envelope).toMatchObject({ ok: false });
  for (const change of [
    { signatures: f.policy.signatures.slice(1) },
    { epoch: 2 },
  ]) {
    writeFileSync(f.file, JSON.stringify({ ...f.policy, ...change }));
    expect(cli(f.args).envelope).toMatchObject({ ok: false });
  }
});
test("policy.audit-verify returns ok for a valid NDJSON chain and fails on a tampered middle entry", () => {
  using f = fixture();
  const event = {
    at: "2026-12-26",
    actor: "A",
    role: "owner",
    action: "read",
    resource: "notes",
    decision: "allow",
    mode: "audit",
    policyDigest: GENESIS_AUDIT_HASH,
    reason: "allowed",
  };
  const a = appendAuditEntry(undefined, event),
    b = appendAuditEntry(a, event),
    c = appendAuditEntry(b, event);
  const rows = [a, b, c];
  const lines = rows.map((row) => JSON.stringify(row)).join("\n");
  const { cli } = f;
  const run = (data: string) => {
    writeFileSync(f.file, data);
    return cli(["policy", "audit-verify", "--file", f.file]);
  };
  for (const data of [lines, JSON.stringify(rows), ""])
    expect(run(data).exitCode).toBe(0);
  for (const data of [
    lines.replace(b.entryHash, GENESIS_AUDIT_HASH),
    lines + "\n{",
    lines + "\ngarbage",
    JSON.stringify([a, c]),
  ])
    expect(run(data).exitCode).toBe(1);
  expect(existsSync(join(f.root, "home"))).toBe(false);
  expect(existsSync(f.device)).toBe(false);
  expect(readdirSync(join(f.root, ".forge"))).toEqual(["config.yaml"]);
});
