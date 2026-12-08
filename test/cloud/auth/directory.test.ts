import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Directory } from "../../../cloud/src/adapters/workers-oauth/directory.ts";
import { storageOf } from "../../../cloud/conformance/storage.ts";
import {
  DEFAULT_INVITE_TTL_MS,
  MAX_INVITE_TTL_MS,
  durableDirectory,
  directoryClient,
  memberAllowed,
  revokeMemberEverywhere,
  type DirectoryIdentity,
  type MemberRole,
} from "../../../cloud/src/auth/directory.ts";
import { approverOf } from "../../../cloud/src/tokens.ts";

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
  const mint = (role: MemberRole = "tester", ttlMs?: number) =>
    client.mintInvite("p", role, ttlMs);
  return {
    client,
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

test("an invite mints, redeems once and makes the tester a member", async () => {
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
    role: "tester",
    usedAt: null,
    revokedAt: null,
  });
  const member = await f.redeem(invite.secret, TESTER);
  expect(member).toMatchObject({
    project: "p",
    issuer: ISSUER,
    subject: "user_Member1",
    role: "tester",
    addedAt: start,
    revokedAt: null,
  });
  expect(member?.approver).toBe(await approverOf(TESTER));
  expect(await f.isMember(TESTER)).toBe(true);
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
  const expiring = await f.mint("tester", 1_000);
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

test("minting keeps the tester role and a lifetime within 30 days", async () => {
  const f = fixture();
  for (const body of [
    { project: "p", role: "owner" },
    { project: "p", role: "tester", ttlMs: MAX_INVITE_TTL_MS + 1 },
    { project: "", role: "tester" },
  ])
    expect(await f.answer("/invites", "POST", body)).toMatchObject({
      status: 400,
    });
  const longest = await f.mint("tester", MAX_INVITE_TTL_MS);
  expect(longest.expiresAt).toBe(start + MAX_INVITE_TTL_MS);
  expect(await f.invites()).toHaveLength(1);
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
