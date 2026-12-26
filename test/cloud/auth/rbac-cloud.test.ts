import { read, commit } from "../state-input.fixture.ts";
import { expect, mock, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as legacy from "../../../cloud/src/issue-commands.ts";
import { COMMAND_TOKEN_LIMIT } from "../../../cloud/src/command-rate-limit.ts";
import * as commands from "../../../cloud/src/v3-commands.ts";
import * as policy from "../../../cloud/src/merge-policy.ts";
import { Project } from "../../../cloud/src/project.ts";
import { Directory } from "../../../cloud/src/adapters/workers-oauth/directory.ts";
import {
  DIRECTORY_SCHEMA,
  addOrgMember,
  bindOrgProject,
  createOrg,
  durableDirectory,
  type MemberRole,
} from "../../../cloud/src/auth/directory.ts";
import type { InviteUpstream } from "../../../cloud/src/auth/invite-browser.ts";
import { writableStore } from "../../../cloud/src/store.ts";
import { approverOf } from "../../../cloud/src/tokens.ts";
import type { IdentityClaims } from "../../../src/ports/identity.ts";
import { browserStorage } from "../browser-storage.fixture.ts";
import { testIdentityVerifier } from "../../contract/lib/identity-verifier.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: crypto.timingSafeEqual.bind(crypto),
  });
await mock.module("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
const { createConfiguredWorker } =
  await import("../../../cloud/src/adapters/workers-oauth/compose.ts");

const start = 1_800_000_000_000;
const day = 86_400_000;
const ORIGIN = "https://w.example";
const ADMIN_TOKEN = "admin-secret";
const ISSUER = "https://clerk.example";
const V3_SEAL_KEY = Buffer.alloc(32, 9).toString("base64url");

type Fetcher = { fetch: (request: Request, env: never) => Promise<Response> };

function fixture(v3 = true) {
  let t = start;
  let expire = false;
  spyOn(Date, "now").mockImplementation(() => t);
  const projectDb = new Database(":memory:");
  const { storage } = browserStorage(projectDb);
  const directoryDb = new Database(":memory:");
  const directoryStore = browserStorage(directoryDb);
  const directoryObject = new Directory({ storage: directoryStore.storage });
  const DIRECTORY = {
    idFromName: (name: string) => name,
    get: () => directoryObject,
  };
  const directory = durableDirectory(DIRECTORY);
  let activeSubject = "user_Agent1";
  const claims = new Map<string, number>();
  const upstream: InviteUpstream = {
    begin: (state) =>
      Promise.resolve(`https://clerk.example/oauth/authorize?s=${state}`),
    verify: async (request, now) => {
      const proof = new URL(request.url).searchParams.get("proof") ?? "";
      const scenario: IdentityClaims = {
        issuer: ISSUER,
        subject: activeSubject,
        audience: "client",
        expiresAt: t + 3_600_000,
        authenticatedAt: t - 1_000,
      };
      const result = await testIdentityVerifier(
        new Map([[proof, scenario]]),
      ).verify(proof, "client", now);
      return {
        ...result,
        ...(result.ok ? { verifiedAudience: result.identity.audience } : {}),
      };
    },
  };
  const redemption = {
    claimOnce: (hash: string, until: number) => {
      if (!Number.isFinite(until) || until <= t || until > t + 660_000)
        return Promise.resolve(false);
      if ((claims.get(hash) ?? 0) > t) return Promise.resolve(false);
      claims.set(hash, until);
      return Promise.resolve(true);
    },
  };
  const oauthNamespace = {
    idFromName: (name: string) => name,
    get: () => ({ fetch: () => Promise.resolve(Response.json({})) }),
  };
  const kv = new Map<string, string>();
  const OAUTH_KV = {
    get: (key: string) => Promise.resolve(kv.get(key) ?? null),
    put: (key: string, value: string) => {
      kv.set(key, value);
      return Promise.resolve();
    },
    delete: (key: string) => {
      kv.delete(key);
      return Promise.resolve();
    },
    list: () => Promise.resolve({ keys: [], list_complete: true, cursor: "" }),
  };
  const vars: Record<string, unknown> = {
    FORGE_CLOUD_PROJECT: "p",
    FORGE_STATE_NAMESPACES: [read.namespace],
    FORGE_V3_PROJECTS: v3 ? "p" : "",
    FORGE_CLOUD_ID_PREFIX: "work",
    V3_SEAL_KEY,
    DEVICE_LOGIN_HMAC_KEY: Buffer.alloc(32, 7).toString("base64url"),
    CLERK_ISSUER: ISSUER,
    FORGE_OWNER_SUBJECT: "user_BootstrapOwner",
    CLERK_CLIENT_ID: "client",
    CLERK_REDIRECT_URI: `${ORIGIN}/callback`,
    FORGE_API_RESOURCE: ORIGIN,
    OAUTH_TIMEOUT_MS: "5000",
    ADMIN_TOKEN,
    OAUTH_KV,
    CODE_REDEMPTION: oauthNamespace,
    GRANT_STATE: oauthNamespace,
    DIRECTORY,
  };
  const holder: { project?: Project } = {};
  vars.PROJECTS = {
    idFromName: (name: string) => name,
    get: () => holder.project,
  };
  holder.project = new Project(
    { storage, id: { toString: () => "p" } },
    vars,
    {
      upstream,
      redemption,
      directory,
    },
    { clock: () => (expire ? (t += 60_000) : t) },
  );
  const worker: Fetcher = createConfiguredWorker();

  const send = async (
    path: string,
    init: {
      method?: string;
      token?: string;
      json?: unknown;
      form?: Record<string, string>;
      cookie?: string;
      ip?: string;
    } = {},
  ) => {
    const method =
      init.method ?? (init.json !== undefined || init.form ? "POST" : "GET");
    const headers: Record<string, string> = {
      "CF-Connecting-IP": init.ip ?? "203.0.113.10",
    };
    if (init.token !== undefined)
      headers.authorization = `Bearer ${init.token}`;
    if (init.cookie !== undefined) headers.Cookie = init.cookie;
    if (init.form !== undefined)
      headers["Content-Type"] = "application/x-www-form-urlencoded";
    if (init.json !== undefined) headers["Content-Type"] = "application/json";
    if (method === "POST") headers.Origin = ORIGIN;
    const body =
      init.form !== undefined
        ? new URLSearchParams(init.form).toString()
        : init.json !== undefined
          ? JSON.stringify(init.json)
          : undefined;
    const response = await worker.fetch(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body }),
      }),
      vars as never,
    );
    const text = await response.text();
    return { status: response.status, text, headers: response.headers };
  };

  const jsonOf = (text: string) =>
    JSON.parse(text) as {
      ok?: boolean;
      value?: Record<string, unknown>;
      result?: Record<string, unknown>;
      error?: { code?: string; message?: string };
    };

  const provision = async () => {
    const reply = await send("/p/p/provision", {
      token: ADMIN_TOKEN,
      json: {},
    });
    expect(reply.status).toBe(200);
  };

  const enroll = async (subject: string, role: MemberRole) => {
    const invite = await directory.mintInvite("p", role);
    const member = await directory.redeemInvite(invite.secret, {
      issuer: ISSUER,
      subject,
    });
    expect(member?.role).toBe(role);
    const issued = await send("/p/p/devices", {
      token: ADMIN_TOKEN,
      json: {
        device: `dev-${subject}`,
        session: `sess-${subject}`,
        ttlMs: day,
        approver: member!.approver,
      },
    });
    expect(issued.status).toBe(200);
    return {
      subject,
      approver: member!.approver,
      token: String(jsonOf(issued.text).value?.token),
    };
  };

  return {
    directory,
    project: holder.project,
    changes: () => projectDb.query("SELECT total_changes() AS n").get(),
    expire: (on = true) => {
      expire = on;
    },
    original: directoryObject.fetch.bind(directoryObject),
    restore: (subject: string) =>
      directoryDb.run(
        "UPDATE domain_cloud_members SET revoked_at=NULL WHERE subject=?",
        [subject],
      ),
    lookups: spyOn(directoryObject, "fetch"),
    change: (subject: string, role: "removed" | "viewer" | "member") => {
      directoryDb.run(
        role === "removed"
          ? "UPDATE domain_cloud_members SET revoked_at=1 WHERE subject=?"
          : role === "member"
            ? "UPDATE domain_cloud_members SET role='member' WHERE subject=?"
            : "UPDATE domain_cloud_members SET role='viewer' WHERE subject=?",
        [subject],
      );
      t += 60_000;
    },
    directoryStorage: directoryStore.storage,
    send,
    jsonOf,
    provision,
    enroll,
    setActiveSubject: (subject: string) => {
      activeSubject = subject;
    },
    close: () => {
      projectDb.close();
      directoryDb.close();
    },
  };
}

test("Cloud DO enforces 5-role RBAC across writes, leases, and member/invite admin routes", async () => {
  const f = fixture();
  try {
    await f.provision();
    const owner = await f.enroll("user_OwnerRole", "owner");
    const admin = await f.enroll("user_AdminRole", "admin");
    const member = await f.enroll("user_MemberRole", "member");
    const agent = await f.enroll("user_AgentRole", "agent");
    const viewer = await f.enroll("user_ViewerRole", "viewer");

    const created = await f.send("/p/p/command", {
      token: member.token,
      json: {
        requestId: "rbac-create-1",
        op: "issue.create",
        input: { title: "Member task" },
        context: { actor: { kind: "human", id: "member" } },
      },
    });
    expect(created.status).toBe(200);
    const issueId = String(f.jsonOf(created.text).result?.id);

    const memberClaim = await f.send("/p/p/claim", {
      token: member.token,
      json: {
        requestId: "rbac-claim-1",
        subject: `issue:${issueId}`,
        holder: {
          actor: { kind: "human", id: "member" },
          session: { id: "sess-user_MemberRole" },
        },
        ttlMs: 60_000,
      },
    });
    expect(memberClaim.status).toBe(200);

    const viewerRead = await f.send("/p/p/command", {
      token: viewer.token,
      json: {
        requestId: "rbac-viewer-read-1",
        op: "issue.list",
        input: {},
        context: { actor: { kind: "human", id: "viewer" } },
      },
    });
    expect(viewerRead.status).toBe(200);

    const viewerHolder = await f.send(
      `/p/p/holder?subject=${encodeURIComponent(`issue:${issueId}`)}`,
      { token: viewer.token },
    );
    expect(viewerHolder.status).toBe(200);

    const viewerWrite = await f.send("/p/p/command", {
      token: viewer.token,
      json: {
        requestId: "rbac-viewer-write-1",
        op: "issue.create",
        input: { title: "Denied" },
        context: { actor: { kind: "human", id: "viewer" } },
      },
    });
    expect([
      viewerWrite.status,
      f.jsonOf(viewerWrite.text).error?.code,
    ]).toEqual([403, "AUTH_FORBIDDEN"]);

    const viewerClaim = await f.send("/p/p/claim", {
      token: viewer.token,
      json: {
        requestId: "rbac-viewer-claim-1",
        subject: "issue:work-99",
        holder: {
          actor: { kind: "human", id: "viewer" },
          session: { id: "sess-user_ViewerRole" },
        },
        ttlMs: 60_000,
      },
    });
    expect([
      viewerClaim.status,
      f.jsonOf(viewerClaim.text).error?.code,
    ]).toEqual([403, "AUTH_FORBIDDEN"]);

    const agentWrite = await f.send("/p/p/command", {
      token: agent.token,
      json: {
        requestId: "rbac-agent-write-1",
        op: "issue.create",
        input: { title: "Agent task" },
        context: { actor: { kind: "agent", id: "agent" } },
      },
    });
    expect(agentWrite.status).toBe(200);

    for (const denied of [member, agent, viewer]) {
      const listMembers = await f.send("/p/p/members", { token: denied.token });
      expect([
        denied.subject,
        listMembers.status,
        f.jsonOf(listMembers.text).error?.code,
      ]).toEqual([denied.subject, 403, "AUTH_FORBIDDEN"]);
      const mintInvite = await f.send("/p/p/invites", {
        token: denied.token,
        json: { role: "viewer" },
      });
      expect([
        denied.subject,
        mintInvite.status,
        f.jsonOf(mintInvite.text).error?.code,
      ]).toEqual([denied.subject, 403, "AUTH_FORBIDDEN"]);
    }

    const agentMintDevice = await f.send("/p/p/devices", {
      token: agent.token,
      json: { device: "bad", session: "s", ttlMs: day },
    });
    expect([
      agentMintDevice.status,
      f.jsonOf(agentMintDevice.text).error?.code,
    ]).toEqual([401, "AUTH_INVALID"]);

    const unattributed = await f.send("/p/p/devices", {
      token: ADMIN_TOKEN,
      json: { device: "bare", session: "s-bare", ttlMs: day },
    });
    const bareToken = String(f.jsonOf(unattributed.text).value?.token);
    const bareAdmin = await f.send("/p/p/invites", {
      token: bareToken,
      json: { role: "viewer" },
    });
    expect([bareAdmin.status, f.jsonOf(bareAdmin.text).error?.code]).toEqual([
      403,
      "AUTH_FORBIDDEN",
    ]);

    const adminMintMember = await f.send("/p/p/invites", {
      token: admin.token,
      json: { role: "member" },
    });
    expect(adminMintMember.status).toBe(201);
    const memberInviteId = String(
      f.jsonOf(adminMintMember.text).value?.inviteId,
    );

    for (const escalated of ["owner", "admin"] as const) {
      const denied = await f.send("/p/p/invites", {
        token: admin.token,
        json: { role: escalated },
      });
      expect([denied.status, f.jsonOf(denied.text).error?.code]).toEqual([
        403,
        "AUTH_FORBIDDEN",
      ]);
    }

    const ownerMintAdmin = await f.send("/p/p/invites", {
      token: owner.token,
      json: { role: "admin" },
    });
    expect(ownerMintAdmin.status).toBe(201);
    const adminInviteId = String(f.jsonOf(ownerMintAdmin.text).value?.inviteId);

    const adminRevokeEscalatedInvite = await f.send("/p/p/invites/revoke", {
      token: admin.token,
      json: { inviteId: adminInviteId },
    });
    expect([
      adminRevokeEscalatedInvite.status,
      f.jsonOf(adminRevokeEscalatedInvite.text).error?.code,
    ]).toEqual([403, "AUTH_FORBIDDEN"]);

    const adminRevokeMemberInvite = await f.send("/p/p/invites/revoke", {
      token: admin.token,
      json: { inviteId: memberInviteId },
    });
    expect(adminRevokeMemberInvite.status).toBe(200);
    expect(f.jsonOf(adminRevokeMemberInvite.text).value).toEqual({
      revoked: true,
    });

    const dirDb = writableStore(f.directoryStorage);
    for (const statement of DIRECTORY_SCHEMA) dirDb.run(statement);
    const org = createOrg(dirDb, "org-guard", start);
    bindOrgProject(dirDb, org.orgId, "p", start);
    await addOrgMember(
      dirDb,
      org.orgId,
      { issuer: ISSUER, subject: "user_OrgOwner" },
      "owner",
      start,
    );

    for (const protectedSubject of [owner.subject, "user_OrgOwner"]) {
      const denied = await f.send("/p/p/members/revoke", {
        token: admin.token,
        json: { issuer: ISSUER, subject: protectedSubject },
      });
      expect([denied.status, f.jsonOf(denied.text).error?.code]).toEqual([
        403,
        "AUTH_FORBIDDEN",
      ]);
    }

    const adminRevokesViewer = await f.send("/p/p/members/revoke", {
      token: admin.token,
      json: { issuer: ISSUER, subject: viewer.subject },
    });
    expect(adminRevokesViewer.status).toBe(200);

    const viewerAfterRevoke = await f.send("/p/p/command", {
      token: viewer.token,
      json: {
        requestId: "rbac-viewer-after-revoke",
        op: "issue.list",
        input: {},
        context: { actor: { kind: "human", id: "viewer" } },
      },
    });
    expect(viewerAfterRevoke.status).toBe(401);

    const ownerRevokesAdmin = await f.send("/p/p/members/revoke", {
      token: owner.token,
      json: { issuer: ISSUER, subject: admin.subject },
    });
    expect(ownerRevokesAdmin.status).toBe(200);

    const adminPromotion = await f.send("/p/p/promotion", {
      token: member.token,
      json: {},
    });
    expect([
      adminPromotion.status,
      f.jsonOf(adminPromotion.text).error?.code,
    ]).toEqual([403, "AUTH_FORBIDDEN"]);
  } finally {
    f.close();
  }
}, 30_000);

test("agent role is refused on browser device approval while member succeeds", async () => {
  const f = fixture();
  try {
    await f.provision();
    const agentInvite = await f.directory.mintInvite("p", "agent");
    await f.directory.redeemInvite(agentInvite.secret, {
      issuer: ISSUER,
      subject: "user_AgentLogin",
    });
    const memberInvite = await f.directory.mintInvite("p", "member");
    await f.directory.redeemInvite(memberInvite.secret, {
      issuer: ISSUER,
      subject: "user_MemberLogin",
    });

    const runApproval = async (subject: string, ip: string) => {
      f.setActiveSubject(subject);
      const started = await f.send("/p/p/loginstart", {
        json: { device: "laptop-1", session: `s-${subject}` },
        ip,
      });
      const login = JSON.parse(started.text) as { user_code: string };
      const page = await f.send("/device", { ip });
      const csrf =
        /__Host-forge_device=([^;]+)/.exec(
          page.headers.get("set-cookie") ?? "",
        )?.[1] ?? "";
      const cookie = `__Host-forge_device=${csrf}`;
      const shown = await f.send("/device", {
        form: { csrf, code: login.user_code },
        cookie,
        ip,
      });
      const challenge =
        /name="challenge" value="([^"]*)"/.exec(shown.text)?.[1] ?? "";
      const ticket =
        /action="\/device\/approve"><input type="hidden" name="csrf" value="[^"]*"><input type="hidden" name="ticket" value="([^"]+)"/.exec(
          shown.text,
        )?.[1] ?? "";
      const decision = await f.send("/device/approve", {
        form: { csrf, ticket, confirm: "yes", challenge },
        cookie,
        ip,
      });
      const state =
        new URL(
          decision.headers.get("location") ?? "https://none.example/",
        ).searchParams.get("s") ?? "";
      const bind = (decision.headers.get("set-cookie") ?? "").split(";")[0]!;
      return f.send(
        `/callback?${new URLSearchParams({ state, code: "clerk-code", proof: subject })}`,
        { cookie: bind, ip },
      );
    };

    const denied = await runApproval("user_AgentLogin", "198.18.1.1");
    expect(denied.status).toBe(403);
    expect(denied.text).toContain("AUTH_FORBIDDEN");

    const approved = await runApproval("user_MemberLogin", "198.18.1.2");
    expect(approved.status).toBe(200);
    expect(approved.text).toContain("approved");
    expect(
      await approverOf({ issuer: ISSUER, subject: "user_MemberLogin" }),
    ).toMatch(/^[0-9a-f]{64}$/);
  } finally {
    f.close();
  }
}, 30_000);

test("directory mutations revalidate actor membership atomically when revoked before device revocation", async () => {
  const f = fixture();
  try {
    await f.provision();
    const owner = await f.enroll("user_AtomicOwner", "owner");
    const admin = await f.enroll("user_AtomicAdmin", "admin");
    const member = await f.enroll("user_AtomicMember", "member");
    const existingInvite = await f.directory.mintInvite(
      "p",
      "member",
      undefined,
      admin.approver,
    );

    await f.directory.revokeMember("p", ISSUER, admin.subject, owner.approver);

    await expect(
      f.directory.mintInvite("p", "member", undefined, admin.approver),
    ).rejects.toThrow("AUTH_FORBIDDEN");
    await expect(f.directory.listInvites("p", admin.approver)).rejects.toThrow(
      "AUTH_FORBIDDEN",
    );
    await expect(f.directory.listMembers("p", admin.approver)).rejects.toThrow(
      "AUTH_FORBIDDEN",
    );
    await expect(
      f.directory.revokeInvite("p", existingInvite.inviteId, admin.approver),
    ).rejects.toThrow("AUTH_FORBIDDEN");
    await expect(
      f.directory.revokeMember("p", ISSUER, member.subject, admin.approver),
    ).rejects.toThrow("AUTH_FORBIDDEN");

    const mintRes = await f.send("/p/p/invites", {
      token: admin.token,
      json: { role: "member" },
    });
    expect(mintRes.status).toBe(403);
    expect(f.jsonOf(mintRes.text).error?.code).toBe("AUTH_FORBIDDEN");
  } finally {
    f.close();
  }
}, 30_000);

test("configured FORGE_OWNER_SUBJECT manages members and invites without a directory row", async () => {
  const f = fixture();
  try {
    await f.provision();
    const member = await f.enroll("user_ManagedByBootstrap", "member");
    const bootstrapApprover = await approverOf({
      issuer: ISSUER,
      subject: "user_BootstrapOwner",
    });
    const issued = await f.send("/p/p/devices", {
      token: ADMIN_TOKEN,
      json: {
        device: "dev-bootstrap-owner",
        session: "sess-bootstrap-owner",
        ttlMs: day,
        approver: bootstrapApprover,
      },
    });
    expect(issued.status).toBe(200);
    const bootstrapToken = String(f.jsonOf(issued.text).value?.token);

    expect(
      (await f.send("/p/p/members", { token: bootstrapToken })).status,
    ).toBe(200);
    expect(
      (await f.send("/p/p/invites", { token: bootstrapToken })).status,
    ).toBe(200);
    const minted = await f.send("/p/p/invites", {
      token: bootstrapToken,
      json: { role: "owner" },
    });
    expect(minted.status).toBe(201);
    const inviteId = String(f.jsonOf(minted.text).value?.inviteId);
    expect(
      (
        await f.send("/p/p/invites/revoke", {
          token: bootstrapToken,
          json: { inviteId },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await f.send("/p/p/members/revoke", {
          token: bootstrapToken,
          json: { issuer: ISSUER, subject: member.subject },
        })
      ).status,
    ).toBe(200);

    const admin = await f.enroll("user_CannotRevokeBootstrap", "admin");
    const lowerInvite = await f.directory.mintInvite("p", "member");
    await f.directory.redeemInvite(lowerInvite.secret, {
      issuer: ISSUER,
      subject: "user_BootstrapOwner",
    });
    const blocked = await f.send("/p/p/members/revoke", {
      token: admin.token,
      json: { issuer: ISSUER, subject: "user_BootstrapOwner" },
    });
    expect(blocked.status).toBe(403);
    expect(f.jsonOf(blocked.text).error?.code).toBe("AUTH_FORBIDDEN");
    expect(
      (await f.send("/p/p/members", { token: bootstrapToken })).status,
    ).toBe(200);
  } finally {
    f.close();
  }
}, 30_000);

for (const change of [
  "removed",
  "viewer",
  "removed on replay",
  "viewer on replay",
  "promoted",
  "v2 removed",
  "MCP removed",
  "unchanged",
] as const) {
  test(`command checks membership after streaming when ${change}`, async () => {
    const f = fixture(change !== "v2 removed");
    const prepare = spyOn(commands, "prepareCloseProof");
    try {
      if (change !== "v2 removed") await f.provision();
      const { token, subject, approver } = await f.enroll(
        "user_Stream",
        change === "promoted" ? "viewer" : "member",
      );
      const json = {
        requestId: "rbac-stream-write",
        op: "issue.create",
        input: { title: "Streamed" },
        context: { actor: { kind: "human", id: "member" } },
      };
      if (change.endsWith("on replay"))
        expect((await f.send("/p/p/command", { token, json })).status).toBe(
          200,
        );
      f.lookups.mockClear();
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (change !== "unchanged")
              f.change(
                subject,
                change === "promoted"
                  ? "member"
                  : change.startsWith("viewer")
                    ? "viewer"
                    : "removed",
              );
            controller.enqueue(new TextEncoder().encode(JSON.stringify(json)));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      const reply = await f.project.fetch(
        new Request(
          ORIGIN + (change === "MCP removed" ? "/p/p/mcp" : "/p/p/command"),
          {
            method: "POST",
            headers:
              change === "MCP removed"
                ? {
                    "X-Forge-Owner": approver,
                    "X-Forge-Owner-Expires": String(start + day),
                  }
                : { authorization: `Bearer ${token}` },
            body,
          },
        ),
      );
      if (change === "promoted") {
        expect(reply.status).toBe(200);
        expect(prepare).toHaveBeenCalledTimes(1);
      } else if (change === "unchanged") {
        expect(reply.status).toBe(200);
        expect(
          f.lookups.mock.calls.filter(
            ([r]) => new URL(r.url).pathname === "/approver-member",
          ),
        ).toHaveLength(1);
      } else {
        expect([
          reply.status,
          f.jsonOf(await reply.text()).error?.code,
        ]).toEqual([403, "AUTH_FORBIDDEN"]);
      }
    } finally {
      prepare.mockRestore();
      f.close();
    }
  }, 30_000);
}

test("expired membership at command recheck permits safe retry", async () => {
  const f = fixture(false);
  try {
    const { token } = await f.enroll("user_Stream", "member");
    const command = (requestId: string, op: string, input: object) =>
      f.send("/p/p/command", {
        token,
        json: {
          requestId,
          op,
          input,
          context: { actor: { kind: "human", id: "member" } },
        },
      });
    const create = () =>
      command("rbac-expired-write", "issue.create", { title: "Delayed" });
    f.expire();
    const reply = await create();
    expect(reply.status).toBe(503);
    expect(f.jsonOf(reply.text).error).toMatchObject({
      code: "UNAVAILABLE",
      retry: "safe",
      message: "Membership check expired. Try again.",
    });
    f.expire(false);
    expect((await create()).status).toBe(200);
    expect((await create()).status).toBe(200);
    const list = await command("rbac-expired-list", "issue.list", {});
    expect(list.status).toBe(200);
    expect(list.text.split('"Delayed"')).toHaveLength(2);
  } finally {
    f.close();
  }
}, 30_000);
for (const same of [true, false]) {
  test(`membership churn for ${same ? "same" : "other"} member bounds directory reads`, async () => {
    const f = fixture();
    try {
      await f.provision();
      const member = await f.enroll("user_Stream", "member");
      const target = same ? member : await f.enroll("user_Other", "member");
      const observer = await f.enroll("user_Observer", "viewer");
      let reads = 0;
      f.lookups.mockImplementation(async (request) => {
        const response = await f.original(request);
        if (
          new URL(request.url).pathname === "/approver-member" &&
          ++reads <= 4
        ) {
          const revoked = await f.send("/p/p/members/revoke", {
            token: ADMIN_TOKEN,
            json: { issuer: ISSUER, subject: target.subject },
          });
          expect(revoked.status).toBe(200);
          f.restore(target.subject);
        }
        return response;
      });
      const reply = await f.project.fetch(
        new Request(ORIGIN + "/p/p/mcp", {
          method: "POST",
          headers: {
            "X-Forge-Owner": member.approver,
            "X-Forge-Owner-Expires": String(start + day),
          },
          body: JSON.stringify({
            op: "issue.create",
            requestId: "rbac-churn",
            input: { title: "Churn" },
            context: { actor: { kind: "human", id: "member" } },
          }),
        }),
      );
      expect(reply.status).toBe(same ? 503 : 200);
      expect(reads).toBe(same ? 3 : 1);
      if (same)
        expect(f.jsonOf(await reply.text()).error).toMatchObject({
          code: "UNAVAILABLE",
          retry: "safe",
        });
      f.lookups.mockImplementation(f.original);
      const list = await f.send("/p/p/command", {
        token: observer.token,
        json: {
          op: "issue.list",
          requestId: "rbac-observe",
          input: {},
          context: { actor: { kind: "human", id: "viewer" } },
        },
      });
      expect(list.status).toBe(200);
      expect(list.text.includes("Churn")).toBe(!same);
    } finally {
      f.close();
    }
  }, 30000);
}
test("delivery policy read rejects membership lost at recheck", async () => {
  const f = fixture(false);
  const original = policy.readMergePolicy;
  const read = spyOn(policy, "readMergePolicy");
  try {
    const { token, subject } = await f.enroll("user_Stream", "member");
    const context = { actor: { kind: "human", id: "member" } };
    const created = await f.send("/p/p/command", {
      token,
      json: {
        op: "issue.create",
        requestId: "rbac-policy-create",
        input: { title: "Policy" },
        context,
      },
    });
    expect(created.status).toBe(200);
    read.mockImplementationOnce(async (...args) => {
      const result = await original(...args);
      f.change(subject, "removed");
      return result;
    });
    const reply = await f.send("/p/p/command", {
      token,
      json: {
        op: "issue.links",
        requestId: "rbac-policy-read",
        includeDeliveryPolicy: true,
        input: { id: f.jsonOf(created.text).result?.id },
        context,
      },
    });
    expect(f.jsonOf(reply.text).error).toMatchObject({
      code: "UNAVAILABLE",
      message: "Membership check expired. Try again.",
    });
  } finally {
    read.mockRestore();
    f.close();
  }
}, 30000);

for (const route of [
  "claim",
  "renew",
  "release",
  "state/commit",
  "feedback-bucket",
]) {
  test(`${route} refuses a streaming demotion without writes`, async () => {
    const state = route === "state/commit";
    const f = fixture(!state);
    try {
      if (!state) await f.provision();
      const { subject, token, approver } = await f.enroll(
        "user_Stream",
        "member",
      );
      const holder = {
        actor: { kind: "human", id: "member" },
        session: { id: "sess-user_Stream" },
      };
      const claim = {
        requestId: "initial-claim",
        subject: "issue:a",
        holder,
        ttlMs: 600000,
      };
      if (route === "renew" || route === "release")
        expect(
          (await f.send("/p/p/claim", { token, json: claim })).status,
        ).toBe(200);
      let json: unknown = {
        ...claim,
        requestId: "stream-" + route,
        ...(route === "claim" ? {} : { generation: 1 }),
        ...(route === "release" ? { ttlMs: undefined } : {}),
      };
      if (state) {
        const version = await f.send("/p/p/state/read", {
          token,
          json: { ...read, context: holder, policyRevision: "discover" },
        });
        expect(version.status).toBe(200);
        const result = f.jsonOf(version.text).result!;
        json = {
          ...commit,
          context: holder,
          policyRevision: result.policyRevision,
          readVersion: result.readVersion,
          readSet: [],
        };
      }
      const feedback = route === "feedback-bucket";
      if (feedback) json = { subject };
      const before = f.changes();
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            f.change(subject, "viewer");
            controller.enqueue(new TextEncoder().encode(JSON.stringify(json)));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      const response = await f.project.fetch(
        new Request(ORIGIN + "/p/p/" + route, {
          method: "POST",
          headers: feedback
            ? {
                "X-Forge-Owner": "oauth-owner:" + approver,
                "X-Forge-Owner-Expires": String(start + day),
              }
            : { authorization: "Bearer " + token },
          body,
        }),
      );
      expect(response.status, await response.clone().text()).toBe(403);
      expect(f.jsonOf(await response.text()).error?.code).toBe(
        "AUTH_FORBIDDEN",
      );
      expect(f.changes()).toEqual(before);
    } finally {
      f.close();
    }
  }, 30000);
}

function memberWrite(
  f: ReturnType<typeof fixture>,
  approver: string,
  requestId: string,
) {
  return f.project.fetch(
    new Request(ORIGIN + "/p/p/mcp", {
      method: "POST",
      headers: {
        "X-Forge-Owner": approver,
        "X-Forge-Owner-Expires": String(start + day),
      },
      body: JSON.stringify(writeBody(requestId)),
    }),
  );
}

function writeBody(requestId: string) {
  return {
    op: "issue.create",
    requestId,
    input: { title: "Restricted" },
    context: { actor: { kind: "human", id: "member" } },
  };
}

test("parallel member writes share a cold cache without retries", async () => {
  const f = fixture();
  try {
    await f.provision();
    const { approver } = await f.enroll("user_Parallel", "member");
    f.lookups.mockClear();
    f.lookups.mockImplementation(async (request) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return f.original(request);
    });
    const responses = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        memberWrite(f, approver, `rbac-parallel-${i}`),
      ),
    );
    expect(responses.map((response) => response.status)).toEqual(
      Array<number>(10).fill(200),
    );
    expect(f.lookups.mock.calls.length).toBeLessThanOrEqual(10);
  } finally {
    f.close();
  }
}, 30_000);

for (const scenario of [
  "warm",
  "pending",
  "newer viewer",
  "newer absence",
] as const) {
  test(`MCP rejects stale membership after ${scenario} lookup`, async () => {
    const f = fixture();
    try {
      await f.provision();
      const { approver, subject } = await f.enroll("user_Race", "member");
      f.lookups.mockClear();
      const revoke = async () => {
        await f.directory.revokeMember("p", ISSUER, subject);
        const response = await f.project.fetch(
          new Request(ORIGIN + "/p/p/revoke", {
            method: "POST",
            body: JSON.stringify({ approver }),
          }),
        );
        expect(response.status).toBe(200);
      };
      if (scenario === "warm") {
        expect((await memberWrite(f, approver, "rbac-warm-cache")).status).toBe(
          200,
        );
        await revoke();
      } else {
        f.lookups.mockImplementationOnce(async (request) => {
          const answer = await f.original(request);
          if (scenario === "pending") await revoke();
          else {
            f.change(
              subject,
              scenario === "newer viewer" ? "viewer" : "removed",
            );
            expect(
              (await memberWrite(f, approver, "rbac-newer-role")).status,
            ).toBe(403);
          }
          return answer;
        });
      }
      expect((await memberWrite(f, approver, "rbac-stale-role")).status).toBe(
        403,
      );
      if (scenario === "newer absence" || scenario === "newer viewer")
        expect(
          f.lookups.mock.calls.filter(
            ([r]) => new URL(r.url).pathname === "/approver-member",
          ),
        ).toHaveLength(2);
      expect((await memberWrite(f, approver, "rbac-follow-up")).status).toBe(
        403,
      );
    } finally {
      f.close();
    }
  }, 30_000);
}

test("directory invite redemption immediately admits a previously absent member", async () => {
  const f = fixture();
  try {
    await f.provision();
    const subject = "user_Invited";
    const approver = await approverOf({ issuer: ISSUER, subject });
    expect((await memberWrite(f, approver, "rbac-before-invite")).status).toBe(
      403,
    );
    await f.enroll(subject, "member");
    expect((await memberWrite(f, approver, "rbac-after-invite")).status).toBe(
      200,
    );
  } finally {
    f.close();
  }
}, 30_000);

for (const path of ["v2", "MCP", "after prepareCloseProof"]) {
  test(`viewer cannot write via ${path}`, async () => {
    const f = fixture(path !== "v2");
    const prepare = spyOn(commands, "prepareCloseProof");
    try {
      if (path !== "v2") await f.provision();
      const { subject, approver, token } = await f.enroll(
        "user_Viewer",
        path === "after prepareCloseProof" ? "member" : "viewer",
      );
      if (path === "after prepareCloseProof")
        prepare.mockImplementationOnce(() => {
          f.change(subject, "viewer");
          return Promise.resolve(undefined);
        });
      const reply =
        path === "MCP"
          ? await memberWrite(f, approver, "rbac-viewer-mcp")
          : await f.send("/p/p/command", {
              token,
              json: writeBody("rbac-viewer-device"),
            });
      expect(reply.status).toBe(403);
      if (path === "after prepareCloseProof")
        expect(prepare).toHaveBeenCalledTimes(1);
    } finally {
      prepare.mockRestore();
      f.close();
    }
  }, 30_000);
}

test("v2 viewer cannot open writable storage even before command recheck", async () => {
  const f = fixture(false);
  const run = spyOn(legacy, "runCommand");
  try {
    const { token } = await f.enroll("user_Viewer", "viewer");
    run.mockImplementationOnce((_, host) => {
      host.open();
      return new Response();
    });
    const reply = await f.send("/p/p/command", {
      token,
      json: writeBody("rbac-open-viewer"),
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(reply.status).toBe(403);
  } finally {
    run.mockRestore();
    f.close();
  }
}, 30_000);

test("absent membership cannot cause unlimited directory reads", async () => {
  const f = fixture();
  try {
    await f.provision();
    const approver = await approverOf({
      issuer: ISSUER,
      subject: "user_Absent",
    });
    for (let i = 0; i < COMMAND_TOKEN_LIMIT; i++)
      expect((await memberWrite(f, approver, "rbac-absent")).status).toBe(403);
    expect((await memberWrite(f, approver, "rbac-absent")).status).toBe(503);
    expect(
      f.lookups.mock.calls.filter(
        ([r]) => new URL(r.url).pathname === "/approver-member",
      ),
    ).toHaveLength(COMMAND_TOKEN_LIMIT);
  } finally {
    f.close();
  }
}, 30_000);

test("v2 revoke by approver clears membership for subsequent device requests", async () => {
  const f = fixture(false);
  try {
    const { token, subject, approver } = await f.enroll(
      "user_Legacy",
      "member",
    );
    expect(
      (await f.send("/p/p/command", { token, json: writeBody("rbac-v2-warm") }))
        .status,
    ).toBe(200);
    await f.directory.revokeMember("p", ISSUER, subject);
    expect(
      (await f.send("/p/p/revoke", { token: ADMIN_TOKEN, json: { approver } }))
        .status,
    ).toBe(200);
    const issued = await f.send("/p/p/devices", {
      token: ADMIN_TOKEN,
      json: {
        device: "dev-reissued",
        session: "sess-reissued",
        ttlMs: day,
        approver,
      },
    });
    expect(issued.status).toBe(200);
    const reply = await f.send("/p/p/command", {
      token: String(f.jsonOf(issued.text).value?.token),
      json: writeBody("rbac-v2-reissued"),
    });
    expect(reply.status).toBe(403);
  } finally {
    f.close();
  }
}, 30_000);
