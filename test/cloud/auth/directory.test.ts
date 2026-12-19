import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Directory } from "../../../cloud/src/adapters/workers-oauth/directory.ts";
import { storageOf } from "../../../cloud/conformance/storage.ts";
import {
  DEFAULT_INVITE_TTL_MS,
  DIRECTORY_SCHEMA,
  MAX_INVITE_TTL_MS,
  MEMBER_ROLES,
  addOrgMember,
  approverRole,
  bindOrgProject,
  canAssignRole,
  canRevokeRole,
  createOrg,
  durableDirectory,
  directoryClient,
  listOrgMembers,
  memberAllowed,
  memberRole,
  memberRoleOf,
  mintInvite,
  redeemInvite,
  revokeMember,
  revokeMemberEverywhere,
  revokeOrgMember,
  roleAllows,
  type DirectoryIdentity,
  type MemberRole,
  type RoleAction,
} from "../../../cloud/src/auth/directory.ts";
import { writableStore } from "../../../cloud/src/store.ts";
import { approverOf, sha256 } from "../../../cloud/src/tokens.ts";

const start = 1_800_000_000_000;
const ISSUER = "https://clerk.example";
const TESTER: DirectoryIdentity = { issuer: ISSUER, subject: "user_Member1" };
const OTHER: DirectoryIdentity = { issuer: ISSUER, subject: "user_Other2" };

function fixture() {
  let t = start;
  spyOn(Date, "now").mockImplementation(() => t);
  const { storage } = storageOf(new Database(":memory:"));
  const directory = new Directory({ storage });
  const namespace = {
    idFromName: (name: string) => name,
    get: () => directory,
  };
  const client = durableDirectory(namespace);
  const fetch = (path: string, method = "GET", body?: unknown) =>
    directory.fetch(
      new Request(`https://directory.internal${path}`, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const answer = async (path: string, method = "GET", body?: unknown) => {
    const response = await fetch(path, method, body);
    return { status: response.status, text: await response.text() };
  };
  const mint = (role: MemberRole = "member", ttlMs?: number) =>
    client.mintInvite("p", role, ttlMs);
  return {
    client,
    storage,
    namespace,
    answer,
    mint,
    redeem: (secret: string, identity: DirectoryIdentity) =>
      client.redeemInvite(secret, identity),
    isMember: (identity: DirectoryIdentity) =>
      client.isMember("p", identity.issuer, identity.subject),
    revokeMember: (identity: DirectoryIdentity) =>
      client.revokeMember("p", identity.issuer, identity.subject),
    invites: () => client.listInvites("p"),
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

test("an invite mints, redeems once and makes the invitee a member", async () => {
  const f = fixture();
  const invite = await f.mint();
  expect(invite.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(invite.inviteId).toMatch(/^[0-9a-f]{64}$/);
  expect(invite.expiresAt).toBe(start + DEFAULT_INVITE_TTL_MS);
  expect(await f.isMember(TESTER)).toBe(false);
  const stored = await f.invites();
  expect(stored).toHaveLength(1);
  expect(stored[0]).toMatchObject({
    inviteId: invite.inviteId,
    project: "p",
    role: "member",
    usedAt: null,
    revokedAt: null,
  });
  const member = await f.redeem(invite.secret, TESTER);
  expect(member).toMatchObject({
    project: "p",
    issuer: ISSUER,
    subject: "user_Member1",
    role: "member",
    addedAt: start,
    revokedAt: null,
  });
  expect(member?.approver).toBe(await approverOf(TESTER));
  expect(await f.isMember(TESTER)).toBe(true);
  expect(await f.client.memberRole!("p", TESTER.issuer, TESTER.subject)).toBe(
    "member",
  );
  expect(await f.client.approverRole!("p", member!.approver)).toBe("member");
  expect(await f.client.listMembers("p")).toHaveLength(1);
  expect((await f.invites())[0]).toMatchObject({
    usedAt: start,
    usedIssuer: ISSUER,
    usedSubject: "user_Member1",
  });
}, 30_000);

test("a spent secret answers exactly like a secret nobody minted", async () => {
  const f = fixture();
  const invite = await f.mint();
  expect(await f.redeem(invite.secret, TESTER)).toBeDefined();
  const spent = await f.answer("/redeem", "POST", {
    secret: invite.secret,
    ...OTHER,
  });
  const unknown = await f.answer("/redeem", "POST", {
    secret: "n".repeat(43),
    ...OTHER,
  });
  expect(spent).toEqual(unknown);
  expect(spent.status).toBe(403);
  expect(spent.text).toContain("AUTH_FORBIDDEN");
  expect(await f.isMember(OTHER)).toBe(false);
  expect(await f.isMember(TESTER)).toBe(true);
}, 30_000);

test("an expired or revoked invite is refused the same way", async () => {
  const f = fixture();
  const expiring = await f.mint("member", 1_000);
  f.advance(1_000);
  expect(await f.redeem(expiring.secret, TESTER)).toBeUndefined();
  const revoked = await f.mint();
  expect(await f.client.revokeInvite("p", revoked.inviteId)).toBe(true);
  expect(await f.redeem(revoked.secret, TESTER)).toBeUndefined();
  expect(await f.client.revokeInvite("p", revoked.inviteId)).toBe(false);
  expect(await f.isMember(TESTER)).toBe(false);
}, 30_000);

test("an active member is returned and the second invite stays unspent", async () => {
  const f = fixture();
  const first = await f.mint();
  const minted = await f.redeem(first.secret, TESTER);
  const second = await f.mint();
  const again = await f.redeem(second.secret, TESTER);
  expect(again).toEqual(minted);
  expect(
    (await f.invites()).find((row) => row.inviteId === second.inviteId),
  ).toMatchObject({ usedAt: null });
  expect(await f.redeem(second.secret, OTHER)).toMatchObject({
    subject: "user_Other2",
  });
}, 30_000);

test("a revoked member who redeems an invite minted after the revocation is active again", async () => {
  const f = fixture();
  const first = await f.mint();
  const member = await f.redeem(first.secret, TESTER);
  expect(await f.revokeMember(TESTER)).toEqual({
    approver: member!.approver,
  });
  expect(await f.isMember(TESTER)).toBe(false);
  f.advance(1);
  const next = await f.mint();
  const restored = await f.redeem(next.secret, TESTER);
  expect(restored).toMatchObject({ subject: "user_Member1", revokedAt: null });
  expect(await f.isMember(TESTER)).toBe(true);
  expect(await f.revokeMember(TESTER)).toEqual({ approver: member!.approver });
  expect(
    (await f.client.listMembers("p")).find(
      (row) => row.subject === "user_Member1",
    ),
  ).toMatchObject({ revokedAt: start + 1 });
}, 30_000);

test("revoking an unknown member is refused", async () => {
  const f = fixture();
  expect(
    await f.answer("/members/revoke", "POST", {
      project: "p",
      ...OTHER,
    }),
  ).toMatchObject({ status: 404 });
}, 30_000);

test("minting accepts the five RBAC roles, rejects legacy tester and keeps lifetime within 30 days", async () => {
  const f = fixture();
  for (const body of [
    { project: "p", role: "tester" },
    { project: "p", role: "superadmin" },
    { project: "p", role: "member", ttlMs: MAX_INVITE_TTL_MS + 1 },
    { project: "", role: "member" },
  ])
    expect(await f.answer("/invites", "POST", body)).toMatchObject({
      status: 400,
    });
  for (const role of MEMBER_ROLES) {
    const minted = await f.mint(role, MAX_INVITE_TTL_MS);
    expect(minted.expiresAt).toBe(start + MAX_INVITE_TTL_MS);
  }
  expect(await f.invites()).toHaveLength(MEMBER_ROLES.length);
}, 30_000);

test("directory transport failures and non-JSON responses are safe to retry", async () => {
  for (const fetch of [
    () => Promise.reject(new Error("down")),
    () => Promise.resolve(new Response("offline", { status: 500 })),
  ]) {
    const client = durableDirectory({
      idFromName: (name: string) => name,
      get: () => ({ fetch }),
    });
    await expect(
      client.revokeMember("p", ISSUER, OTHER.subject),
    ).rejects.toMatchObject({
      error: { code: "UNAVAILABLE", retry: "safe" },
    });
  }
}, 30_000);

test("a directory with no binding refuses members and never reads", async () => {
  for (const env of [{}, { DIRECTORY: {} }, { DIRECTORY: null }])
    expect(directoryClient(env)).toBeUndefined();
  expect(await memberAllowed(undefined, "p", TESTER)).toBe(false);
  const down = durableDirectory({
    idFromName: (name: string) => name,
    get: () => ({ fetch: () => Promise.reject(new Error("down")) }),
  });
  expect(await memberAllowed(down, "p", TESTER)).toBe(false);
}, 30_000);

test("revoking everywhere revokes the member and their devices by approver", async () => {
  const f = fixture();
  const invite = await f.mint();
  const member = await f.redeem(invite.secret, TESTER);
  const calls: { url: string; body: string }[] = [];
  let status = 200;
  const projects = {
    idFromName: (name: string) => name,
    get: (_project: unknown) => ({
      fetch: async (request: Request) => {
        calls.push({ url: request.url, body: await request.text() });
        return Response.json(
          status === 200
            ? { ok: true, value: { revoked: [{ device: "laptop-1" }] } }
            : { ok: false, error: { code: "INTERNAL" } },
          { status },
        );
      },
    }),
  };
  const env = { DIRECTORY: f.namespace, PROJECTS: projects };
  const done = await revokeMemberEverywhere(
    env,
    "p",
    TESTER.issuer,
    TESTER.subject,
  );
  expect(done).toEqual({
    member: { approver: member!.approver },
    devices: { ok: true, value: { revoked: [{ device: "laptop-1" }] } },
  });
  expect(calls).toEqual([
    {
      url: "https://project.internal/p/p/revoke",
      body: JSON.stringify({ approver: member!.approver }),
    },
  ]);
  expect(await f.isMember(TESTER)).toBe(false);
  status = 500;
  const failed = await revokeMemberEverywhere(
    env,
    "p",
    TESTER.issuer,
    TESTER.subject,
  );
  expect(failed.devices).toEqual({
    ok: false,
    error: { code: "INTERNAL" },
  });
  expect(await f.isMember(TESTER)).toBe(false);
  status = 200;
  expect(
    await revokeMemberEverywhere(env, "p", TESTER.issuer, TESTER.subject),
  ).toMatchObject({
    member: { approver: member!.approver },
    devices: { ok: true },
  });
}, 30_000);

test("revoking everywhere needs both bindings", async () => {
  const f = fixture();
  const invite = await f.mint();
  await f.redeem(invite.secret, TESTER);
  for (const env of [{ PROJECTS: {} }, { DIRECTORY: f.namespace }]) {
    const caught = (await revokeMemberEverywhere(
      env,
      "p",
      TESTER.issuer,
      TESTER.subject,
    ).catch((error: unknown) => error)) as {
      error?: { code?: string };
    };
    expect(caught?.error?.code).toBe("AUTH_CONFIG_UNAVAILABLE");
  }
}, 30_000);

test("5-role RBAC capability and delegation matrix enforces least privilege", () => {
  const expected: Record<MemberRole, Record<RoleAction, boolean>> = {
    owner: {
      read: true,
      write: true,
      device_approve: true,
      manage_members: true,
      owner_admin: true,
    },
    admin: {
      read: true,
      write: true,
      device_approve: true,
      manage_members: true,
      owner_admin: false,
    },
    member: {
      read: true,
      write: true,
      device_approve: true,
      manage_members: false,
      owner_admin: false,
    },
    agent: {
      read: true,
      write: true,
      device_approve: false,
      manage_members: false,
      owner_admin: false,
    },
    viewer: {
      read: true,
      write: false,
      device_approve: true,
      manage_members: false,
      owner_admin: false,
    },
  };
  for (const role of MEMBER_ROLES) {
    for (const [action, allowed] of Object.entries(expected[role]))
      expect(roleAllows(role, action as RoleAction)).toBe(allowed);
  }
  for (const target of MEMBER_ROLES) {
    expect(canAssignRole("owner", target)).toBe(true);
    expect(canRevokeRole("owner", target)).toBe(true);
    expect(canAssignRole("admin", target)).toBe(
      target === "member" || target === "agent" || target === "viewer",
    );
    expect(canRevokeRole("admin", target)).toBe(
      target === "member" || target === "agent" || target === "viewer",
    );
    for (const lower of ["member", "agent", "viewer"] as const) {
      expect(canAssignRole(lower, target)).toBe(false);
      expect(canRevokeRole(lower, target)).toBe(false);
    }
  }
}, 30_000);

test("org tables grant inherited roles and fail closed on project or org revocation", async () => {
  const { storage } = storageOf(new Database(":memory:"));
  const db = writableStore(storage);
  for (const statement of DIRECTORY_SCHEMA) db.run(statement);
  expect(() => createOrg(db, "Bad_Slug!", start)).toThrow("Invalid org slug");
  const org = createOrg(db, "acme-team", start);
  expect(org.slug).toBe("acme-team");
  expect(() => createOrg(db, "acme-team", start)).toThrow(
    "Org slug already exists",
  );
  expect(() => bindOrgProject(db, "org_missing", "p", start)).toThrow(
    "No such org",
  );
  bindOrgProject(db, org.orgId, "p", start);
  const added = await addOrgMember(db, org.orgId, TESTER, "admin", start);
  expect(added).toMatchObject({
    orgId: org.orgId,
    issuer: ISSUER,
    subject: TESTER.subject,
    role: "admin",
    revokedAt: null,
  });
  expect(listOrgMembers(db, org.orgId)).toHaveLength(1);
  expect(memberRole(db, "p", ISSUER, TESTER.subject)).toBe("admin");
  expect(approverRole(db, "p", added.approver)).toBe("admin");
  expect(memberRole(db, "other-proj", ISSUER, TESTER.subject)).toBeUndefined();

  const viewerInvite = await mintInvite(db, "p", "viewer", 60_000, start);
  const directViewer = await redeemInvite(
    db,
    viewerInvite.secret,
    TESTER,
    start,
  );
  expect(directViewer?.role).toBe("viewer");
  expect(memberRole(db, "p", ISSUER, TESTER.subject)).toBe("viewer");
  expect(approverRole(db, "p", added.approver)).toBe("viewer");

  revokeMember(db, "p", ISSUER, TESTER.subject, start + 1);
  expect(memberRole(db, "p", ISSUER, TESTER.subject)).toBeUndefined();
  expect(approverRole(db, "p", added.approver)).toBeUndefined();

  const orgOnly = await addOrgMember(db, org.orgId, OTHER, "member", start);
  expect(memberRole(db, "p", ISSUER, OTHER.subject)).toBe("member");
  expect(approverRole(db, "p", orgOnly.approver)).toBe("member");
  expect(revokeMember(db, "p", ISSUER, OTHER.subject, start + 2)).toEqual({
    approver: orgOnly.approver,
  });
  expect(memberRole(db, "p", ISSUER, OTHER.subject)).toBeUndefined();
  expect(approverRole(db, "p", orgOnly.approver)).toBeUndefined();
  expect(revokeMember(db, "p", ISSUER, OTHER.subject, start + 3)).toEqual({
    approver: orgOnly.approver,
  });

  const third: DirectoryIdentity = { issuer: ISSUER, subject: "user_Third3" };
  const thirdOrg = await addOrgMember(db, org.orgId, third, "member", start);
  expect(memberRole(db, "p", ISSUER, third.subject)).toBe("member");
  expect(
    revokeOrgMember(db, org.orgId, ISSUER, third.subject, start + 4),
  ).toEqual({
    approver: thirdOrg.approver,
  });
  expect(memberRole(db, "p", ISSUER, third.subject)).toBeUndefined();
  expect(approverRole(db, "p", thirdOrg.approver)).toBeUndefined();
  expect(
    revokeMember(db, "p", ISSUER, third.subject, start + 5),
  ).toBeUndefined();
}, 30_000);

test("upgrading a directory migrates persisted tester members and invites to member", async () => {
  const { storage } = storageOf(new Database(":memory:"));
  const db = writableStore(storage);
  db.run(
    "CREATE TABLE domain_cloud_members (project TEXT NOT NULL, issuer TEXT NOT NULL, subject TEXT NOT NULL, approver TEXT NOT NULL, role TEXT NOT NULL, invite_hash TEXT NOT NULL, added_at INTEGER NOT NULL, revoked_at INTEGER, PRIMARY KEY (project, issuer, subject))",
  );
  db.run(
    "CREATE TABLE domain_cloud_invites (hash TEXT PRIMARY KEY, project TEXT NOT NULL, role TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, used_issuer TEXT, used_subject TEXT, revoked_at INTEGER)",
  );
  const existingApprover = await approverOf(TESTER);
  db.run(
    "INSERT INTO domain_cloud_members (project, issuer, subject, approver, role, invite_hash, added_at, revoked_at) VALUES (?, ?, ?, ?, 'tester', 'legacy-hash', ?, NULL)",
    ["p", ISSUER, TESTER.subject, existingApprover, start],
  );
  const secret = "legacy-secret-for-tester-invite-upgrade-test1";
  const secretHash = await sha256(secret);
  db.run(
    "INSERT INTO domain_cloud_invites (hash, project, role, created_at, expires_at) VALUES (?, 'p', 'tester', ?, ?)",
    [secretHash, start, start + 60_000],
  );
  const upgraded = durableDirectory({
    idFromName: (name: string) => name,
    get: () => new Directory({ storage }),
  });
  expect(await upgraded.isMember("p", ISSUER, TESTER.subject)).toBe(true);
  expect(await upgraded.memberRole!("p", ISSUER, TESTER.subject)).toBe(
    "member",
  );
  expect(await upgraded.approverRole!("p", existingApprover)).toBe("member");
  const redeemed = await upgraded.redeemInvite(secret, OTHER);
  expect(redeemed).toMatchObject({
    project: "p",
    issuer: ISSUER,
    subject: OTHER.subject,
    role: "member",
  });
}, 30_000);

test("memberRoleOf falls back cleanly and fails closed on corrupted stored roles", async () => {
  const f = fixture();
  const invite = await f.mint("viewer");
  const redeemed = await f.redeem(invite.secret, TESTER);
  expect(await memberRoleOf(f.client, "p", TESTER)).toBe("viewer");
  expect(await f.client.approverRole!("p", redeemed!.approver)).toBe("viewer");
  const db = writableStore(f.storage);
  db.run("UPDATE domain_cloud_members SET role='corrupt' WHERE subject=?", [
    TESTER.subject,
  ]);
  expect(await memberRoleOf(f.client, "p", TESTER)).toBeUndefined();
  expect(await f.isMember(TESTER)).toBe(false);
  expect(await f.client.approverRole!("p", redeemed!.approver)).toBeUndefined();
}, 30_000);
