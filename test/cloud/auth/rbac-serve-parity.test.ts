import { request as httpRequest } from "node:http";
import { expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Project } from "../../../cloud/src/project.ts";
import { Directory } from "../../../cloud/src/adapters/workers-oauth/directory.ts";
import {
  DIRECTORY_SCHEMA,
  addOrgMember,
  bindOrgProject,
  createOrg,
  durableDirectory,
  memberRole,
  mintInvite,
  redeemInvite,
  revokeMember as revokeDirectoryMember,
  type MemberRole,
} from "../../../cloud/src/auth/directory.ts";
import { createV3Host, type V3Call } from "../../../cloud/src/serve-bridge.ts";
import {
  appendStreams,
  STREAM_LIMITS,
} from "../../../cloud/src/stream-store.ts";
import { writableStore } from "../../../cloud/src/store.ts";
import { approverOf } from "../../../cloud/src/tokens.ts";
import {
  hasPriorV3RestoreState,
  hasV2Data,
  V3_TOKENS,
} from "../../../cloud/src/v3-store.ts";
import { ProjectStore } from "../../../src/serve/project-store.ts";
import { Registry } from "../../../src/serve/registry.ts";
import { createServeServer } from "../../../src/serve/server.ts";
import { createWsServerPort } from "../../../src/adapters/ws-server/index.ts";
import { browserStorage } from "../browser-storage.fixture.ts";
import { makeDatabase, makeOpener } from "../../serve/support.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: crypto.timingSafeEqual.bind(crypto),
  });
await mock.module("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
const { createConfiguredWorker } =
  await import("../../../cloud/src/adapters/workers-oauth/compose.ts");

const ORIGIN = "https://w.example";
const ADMIN_TOKEN = "admin-secret";
const ISSUER = "https://clerk.example";
const V3_SEAL_KEY = Buffer.alloc(32, 9).toString("base64url");
const day = 86_400_000;

type Reply = { status: number; text: string; headers: Headers };
type Send = (
  path: string,
  init?: {
    method?: string;
    token?: string;
    json?: unknown;
    headers?: Record<string, string>;
  },
) => Promise<Reply>;

type Backend = {
  readonly send: Send;
  readonly serve?: boolean;
  readonly redeem: (secret: string, subject: string) => Promise<void>;
  readonly addOrgOwner: (subject: string) => Promise<void>;
  readonly revokeMemberDirect: (subject: string) => void | Promise<void>;
  readonly sync: (token: string) => Promise<Reply>;
  readonly close: () => Promise<void> | void;
};

type Enrolled = {
  readonly role: MemberRole;
  readonly subject: string;
  readonly token: string;
};

const jsonOf = (text: string) =>
  JSON.parse(text) as {
    ok?: boolean;
    value?: Record<string, unknown>;
    result?: Record<string, unknown>;
    error?: { code?: string; message?: string };
  };

const requestInit = (input?: {
  method?: string;
  token?: string;
  json?: unknown;
  headers?: Record<string, string>;
}) => {
  const method = input?.method ?? (input?.json === undefined ? "GET" : "POST");
  const headers: Record<string, string> = {
    "CF-Connecting-IP": "203.0.113.10",
    Origin: ORIGIN,
    ...(input?.headers ?? {}),
  };
  if (input?.token !== undefined)
    headers.authorization = `Bearer ${input.token}`;
  if (input?.json !== undefined) headers["Content-Type"] = "application/json";
  return {
    method,
    headers,
    ...(input?.json === undefined ? {} : { body: JSON.stringify(input.json) }),
  };
};

const codeOf = (reply: Reply): string | undefined => {
  try {
    return jsonOf(reply.text).error?.code;
  } catch {
    return undefined;
  }
};

const expectDenied = (label: string, reply: Reply): void =>
  expect([label, reply.status, codeOf(reply)]).toEqual([
    label,
    403,
    "AUTH_FORBIDDEN",
  ]);

function cloudBackend(): Backend {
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
  const oauthNamespace = {
    idFromName: (name: string) => name,
    get: () => ({ fetch: () => Promise.resolve(Response.json({})) }),
  };
  const kv = new Map<string, string>();
  const vars: Record<string, unknown> = {
    FORGE_CLOUD_PROJECT: "p",
    FORGE_V3_PROJECTS: "p",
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
    OAUTH_KV: {
      get: (key: string) => Promise.resolve(kv.get(key) ?? null),
      put: (key: string, value: string) => {
        kv.set(key, value);
        return Promise.resolve();
      },
      delete: (key: string) => {
        kv.delete(key);
        return Promise.resolve();
      },
      list: () =>
        Promise.resolve({ keys: [], list_complete: true, cursor: "" }),
    },
    CODE_REDEMPTION: oauthNamespace,
    GRANT_STATE: oauthNamespace,
    DIRECTORY,
  };
  const holder: { project?: Project } = {};
  vars.PROJECTS = {
    idFromName: (name: string) => name,
    get: () => holder.project,
  };
  holder.project = new Project({ storage, id: { toString: () => "p" } }, vars, {
    directory,
  });
  const worker = createConfiguredWorker();
  return {
    send: async (path, input) => {
      const response = await worker.fetch(
        new Request(`${ORIGIN}${path}`, requestInit(input)),
        vars as never,
      );
      return {
        status: response.status,
        text: await response.text(),
        headers: response.headers,
      };
    },
    redeem: async (secret, subject) => {
      const member = await directory.redeemInvite(secret, {
        issuer: ISSUER,
        subject,
      });
      expect(member).not.toBeUndefined();
    },
    addOrgOwner: async (subject) => {
      const db = writableStore(directoryStore.storage);
      for (const statement of DIRECTORY_SCHEMA) db.run(statement);
      const now = Date.now();
      const org = createOrg(db, "org-guard", now);
      bindOrgProject(db, org.orgId, "p", now);
      await addOrgMember(
        db,
        org.orgId,
        { issuer: ISSUER, subject },
        "owner",
        now,
      );
    },
    revokeMemberDirect: async (subject) => {
      const member = await directory.revokeMember("p", ISSUER, subject);
      expect(member.approver).not.toBe("");
    },
    sync: async (token) => {
      const response = await worker.fetch(
        new Request(`${ORIGIN}/p/p/sync`, {
          headers: { authorization: `Bearer ${token}`, upgrade: "websocket" },
        }),
        vars as never,
      );
      return {
        status: response.status,
        text: await response.text(),
        headers: response.headers,
      };
    },
    close: () => {
      projectDb.close();
      directoryDb.close();
    },
  };
}

const upgradeReply = (origin: string, token: string): Promise<Reply> =>
  new Promise((resolveProbe, rejectProbe) => {
    const probe = httpRequest(
      new URL(`${origin}/p/p/sync`),
      {
        method: "GET",
        headers: {
          authorization: `Bearer ${token}`,
          connection: "upgrade",
          upgrade: "websocket",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          "sec-websocket-version": "13",
        },
      },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          text += chunk;
        });
        response.on("end", () =>
          resolveProbe({
            status: response.statusCode ?? 0,
            text,
            headers: new Headers(),
          }),
        );
      },
    );
    probe.on("upgrade", () => {
      resolveProbe({ status: 101, text: "", headers: new Headers() });
      probe.destroy();
    });
    probe.on("error", rejectProbe);
    probe.end();
  });

async function serveBackend(
  now = Date.now,
  streams = false,
): Promise<
  Backend & {
    opened(): number;
    db(name?: string): ReturnType<typeof makeDatabase>;
    checkpoint(name?: string): Promise<unknown>;
  }
> {
  const registryDb = makeDatabase();
  const registry = new Registry(registryDb);
  registry.init(ADMIN_TOKEN);
  registry.register("p", "/data/p.sqlite", 1);
  registry.register("q", "/data/q.sqlite", 1);
  const opener = makeOpener();
  const projects = new ProjectStore(registry, "/data", opener.open, (db) => {
    (db as unknown as { close(): void }).close();
  });
  const host = createV3Host({
    env: {
      CLERK_ISSUER: ISSUER,
      FORGE_OWNER_SUBJECT: "user_BootstrapOwner",
      ...(streams ? { FORGE_HOME_STREAMS: "1" } : {}),
    },
  });
  const server = createServeServer({
    registry,
    now,
    projects,
    handler: host.handler,
    streams: host.streams,
    tokens: host.tokens,
    sync: host.sync,
    sockets: createWsServerPort({ maxPayload: 64 * 1024 }),
    closeRegistry: () => registryDb.close(),
  });
  const { port } = await server.listen(0);
  const origin = `http://127.0.0.1:${port}`;
  const projectDb = (name = "p") => {
    const db = opener.byPath.get(`/data/${name}.sqlite`);
    if (db === undefined) throw new Error("project database is not open");
    return db;
  };
  return {
    serve: true,
    opened: () => opener.byPath.size,
    db: projectDb,
    checkpoint: async (name = "p") => {
      const handle = await projects.open(name);
      return host.checkpoint(handle.db, handle.seal);
    },
    send: async (path, input) => {
      const response = await fetch(`${origin}${path}`, requestInit(input));
      return {
        status: response.status,
        text: await response.text(),
        headers: response.headers,
      };
    },
    redeem: async (secret, subject) => {
      const member = await redeemInvite(
        projectDb(),
        secret,
        { issuer: ISSUER, subject },
        Date.now(),
      );
      expect(member).not.toBeUndefined();
    },
    addOrgOwner: async (subject) => {
      const db = projectDb();
      const now = Date.now();
      const org = createOrg(db, "org-guard", now);
      bindOrgProject(db, org.orgId, "p", now);
      await addOrgMember(
        db,
        org.orgId,
        { issuer: ISSUER, subject },
        "owner",
        now,
      );
    },
    revokeMemberDirect: (subject) => {
      const member = revokeDirectoryMember(
        projectDb(),
        "p",
        ISSUER,
        subject,
        Date.now(),
      );
      expect(member).not.toBeUndefined();
    },
    sync: (token) => upgradeReply(origin, token),
    close: async () => {
      await server.close();
      await host.close();
    },
  };
}

const provision = async (send: Send) => {
  const reply = await send("/p/p/provision", {
    token: ADMIN_TOKEN,
    json: {},
  });
  expect(reply.status).toBe(200);
};

const enroll = async (
  f: Backend,
  role: MemberRole,
  label: string = role,
): Promise<Enrolled> => {
  const subject = `user_${label}`;
  const secret = await inviteSecret(f, role);
  if (!f.serve) await f.redeem(secret, subject);
  const token = await issue(f, subject);
  if (f.serve) {
    const reply = await redeem(f, token, subject, secret);
    expect(reply.status).toBe(200);
    expect(jsonOf(reply.text).value).toEqual({ project: "p", role });
  }
  return { role, subject, token };
};

const inviteSecret = async (f: Backend, role: MemberRole, ttlDays = 1) => {
  const invite = await f.send("/p/p/invites", {
    token: ADMIN_TOKEN,
    json: { role, ttlDays },
  });
  expect(invite.status).toBe(201);
  const url = jsonOf(invite.text).value?.url;
  expect(typeof url).toBe("string");
  const secret = String(url).split("#")[1]!;
  expect(secret).not.toBe("");
  return secret;
};

const issue = async (
  f: Backend,
  subject: string,
  project = "p",
  attributed = true,
  ttlMs = day,
) => {
  const approver = await approverOf({ issuer: ISSUER, subject });
  const issued = await f.send(`/p/${project}/devices`, {
    token: ADMIN_TOKEN,
    json: {
      device: `dev-${subject}`,
      session: `sess-${subject}`,
      ttlMs,
      ...(attributed ? { approver } : {}),
    },
  });
  expect(issued.status).toBe(200);
  return String(jsonOf(issued.text).value?.token);
};

const redeem = async (
  f: Backend,
  token: string,
  subject: string,
  secret: string,
  project = "p",
) => {
  const reply = await f.send(`/p/${project}/invites/redeem`, {
    token,
    json: { issuer: ISSUER, subject, secret },
  });
  expect(reply.text).not.toContain(secret);
  return reply;
};

const actorOf = (actor: Enrolled) => ({
  kind: actor.role === "agent" ? "agent" : "human",
  id: actor.subject,
});

const command = (
  send: Send,
  actor: Enrolled,
  requestId: string,
  op: string,
  input: Record<string, unknown>,
) =>
  send("/p/p/command", {
    token: actor.token,
    json: {
      requestId,
      op,
      input,
      context: { actor: actorOf(actor) },
    },
  });

const claim = (
  send: Send,
  actor: Enrolled,
  requestId: string,
  subject: string,
) =>
  send("/p/p/claim", {
    token: actor.token,
    json: {
      requestId,
      subject,
      holder: {
        actor: actorOf(actor),
        session: { id: `sess-${actor.subject}` },
      },
      ttlMs: 60_000,
    },
  });

const commandMatrix = [
  { role: "member", kind: "write", status: 200 },
  { role: "agent", kind: "write", status: 200 },
  { role: "viewer", kind: "read", status: 200 },
  { role: "viewer", kind: "holder", status: 200 },
  { role: "viewer", kind: "write", status: 403, code: "AUTH_FORBIDDEN" },
  { role: "viewer", kind: "claim", status: 403, code: "AUTH_FORBIDDEN" },
] as const;

const memberAdminMatrix = [
  { role: "member" },
  { role: "agent" },
  { role: "viewer" },
] as const;

const escalatedRoles = ["owner", "admin"] as const;

test("serve directory tables alone are not legacy project work state", () => {
  const db = makeDatabase();
  for (const statement of DIRECTORY_SCHEMA) db.run(statement);
  expect(hasV2Data(db, undefined, undefined)).toBe(false);
  expect(hasPriorV3RestoreState(db)).toBe(false);
  db.close();
}, 30_000);

for (const backend of ["cloud", "serve"] as const) {
  test(`${backend} returns NOT_FOUND when an owner revokes an unknown member`, async () => {
    const f = backend === "cloud" ? cloudBackend() : await serveBackend();
    try {
      await provision(f.send);
      const owner = await enroll(f, "owner");
      const reply = await f.send("/p/p/members/revoke", {
        token: owner.token,
        json: { issuer: ISSUER, subject: "user_NeverInvited" },
      });
      expect(reply.status).toBe(404);
      expect(jsonOf(reply.text)).toMatchObject({
        ok: false,
        error: { code: "NOT_FOUND", message: "No such member" },
      });
    } finally {
      await f.close();
    }
  }, 30_000);

  test(`${backend} enforces the shared 5-role matrix`, async () => {
    const f = backend === "cloud" ? cloudBackend() : await serveBackend();
    try {
      await provision(f.send);
      const actors = new Map<MemberRole, Enrolled>();
      for (const role of [
        "owner",
        "admin",
        "member",
        "agent",
        "viewer",
      ] as const)
        actors.set(role, await enroll(f, role));
      const owner = actors.get("owner")!;
      const admin = actors.get("admin")!;
      const member = actors.get("member")!;
      const agent = actors.get("agent")!;
      const viewer = actors.get("viewer")!;

      const created = await command(
        f.send,
        member,
        `${backend}-create-root`,
        "issue.create",
        { title: "Member task" },
      );
      expect(created.status).toBe(200);
      const issueId = String(jsonOf(created.text).result?.id);
      const memberClaim = await claim(
        f.send,
        member,
        `${backend}-claim-root`,
        `issue:${issueId}`,
      );
      expect(memberClaim.status).toBe(200);

      for (const row of commandMatrix) {
        const actor = actors.get(row.role)!;
        const reply =
          row.kind === "read"
            ? await command(
                f.send,
                actor,
                `${backend}-${row.kind}-${row.role}`,
                "issue.list",
                {},
              )
            : row.kind === "write"
              ? await command(
                  f.send,
                  actor,
                  `${backend}-${row.kind}-${row.role}`,
                  "issue.create",
                  { title: `${row.role} task` },
                )
              : row.kind === "claim"
                ? await claim(
                    f.send,
                    actor,
                    `${backend}-${row.kind}-${row.role}`,
                    "issue:work-99",
                  )
                : await f.send(
                    `/p/p/holder?subject=${encodeURIComponent(`issue:${issueId}`)}`,
                    { token: actor.token },
                  );
        expect([row.kind, row.role, reply.status, codeOf(reply)]).toEqual([
          row.kind,
          row.role,
          row.status,
          "code" in row ? row.code : undefined,
        ]);
      }

      for (const row of memberAdminMatrix) {
        const actor = actors.get(row.role)!;
        const listMembers = await f.send("/p/p/members", {
          token: actor.token,
        });
        expectDenied(row.role, listMembers);
        const mintInvite = await f.send("/p/p/invites", {
          token: actor.token,
          json: { role: "viewer" },
        });
        expectDenied(row.role, mintInvite);
      }

      for (const actor of [owner, admin]) {
        const members = await f.send("/p/p/members", { token: actor.token });
        expect(members.status).toBe(200);
        const memberRows = jsonOf(members.text).value?.members as Record<
          string,
          unknown
        >[];
        expect(memberRows.length).toBe(5);
        expect(Object.keys(memberRows[0]!).sort()).toEqual([
          "addedAt",
          "approver",
          "issuer",
          "project",
          "revokedAt",
          "role",
          "subject",
        ]);
        const invites = await f.send("/p/p/invites", { token: actor.token });
        expect(invites.status).toBe(200);
        const inviteRows = jsonOf(invites.text).value?.invites as Record<
          string,
          unknown
        >[];
        expect(inviteRows.length).toBe(5);
        expect(Object.keys(inviteRows[0]!).sort()).toEqual([
          "createdAt",
          "expiresAt",
          "inviteId",
          "project",
          "revokedAt",
          "role",
          "usedAt",
          "usedIssuer",
          "usedSubject",
        ]);
      }

      const deniedDirectoryProbe = async (actor: Enrolled) => {
        const inviteId = "invite-denied";
        const target = { issuer: ISSUER, subject: member.subject };
        const replies = [
          await f.send("/p/p/members", { token: actor.token }),
          await f.send("/p/p/invites", { token: actor.token }),
          await f.send("/p/p/invites/revoke", {
            token: actor.token,
            json: { inviteId },
          }),
          await f.send("/p/p/members/revoke", {
            token: actor.token,
            json: target,
          }),
        ];
        for (const [index, reply] of replies.entries())
          expectDenied(`${actor.role} directory ${index}`, reply);
      };
      await deniedDirectoryProbe(member);
      await deniedDirectoryProbe(viewer);

      for (const actor of [owner, admin]) {
        const members = await f.send("/p/p/members", { token: actor.token });
        expect(members.status).toBe(200);
        const invites = await f.send("/p/p/invites", { token: actor.token });
        expect(invites.status).toBe(200);
        const minted = await f.send("/p/p/invites", {
          token: actor.token,
          json: { role: "viewer" },
        });
        expect(minted.status).toBe(201);
        const inviteId = String(jsonOf(minted.text).value?.inviteId);
        const inviteRevoked = await f.send("/p/p/invites/revoke", {
          token: actor.token,
          json: { inviteId },
        });
        expect(inviteRevoked.status).toBe(200);
        const target = await enroll(
          f,
          "member",
          `DirectoryTarget${actor.role}${backend}`,
        );
        const memberRevoked = await f.send("/p/p/members/revoke", {
          token: actor.token,
          json: { issuer: ISSUER, subject: target.subject },
        });
        expect(memberRevoked.status).toBe(200);
      }

      const agentMintDevice = await f.send("/p/p/devices", {
        token: agent.token,
        json: { device: "bad", session: "s", ttlMs: day },
      });
      expect([agentMintDevice.status, codeOf(agentMintDevice)]).toEqual([
        401,
        "AUTH_INVALID",
      ]);

      const unattributed = await f.send("/p/p/devices", {
        token: ADMIN_TOKEN,
        json: { device: "bare", session: "s-bare", ttlMs: day },
      });
      expect(unattributed.status).toBe(200);
      const bareToken = String(jsonOf(unattributed.text).value?.token);
      const bareAdmin = await f.send("/p/p/invites", {
        token: bareToken,
        json: { role: "viewer" },
      });
      expectDenied("bare", bareAdmin);

      const adminMintMember = await f.send("/p/p/invites", {
        token: admin.token,
        json: { role: "member" },
      });
      expect(adminMintMember.status).toBe(201);
      const memberInviteId = String(
        jsonOf(adminMintMember.text).value?.inviteId,
      );
      for (const role of escalatedRoles) {
        const denied = await f.send("/p/p/invites", {
          token: admin.token,
          json: { role },
        });
        expectDenied(role, denied);
      }

      const ownerMintAdmin = await f.send("/p/p/invites", {
        token: owner.token,
        json: { role: "admin" },
      });
      expect(ownerMintAdmin.status).toBe(201);
      const adminInviteId = String(jsonOf(ownerMintAdmin.text).value?.inviteId);
      const adminRevokeEscalatedInvite = await f.send("/p/p/invites/revoke", {
        token: admin.token,
        json: { inviteId: adminInviteId },
      });
      expectDenied("admin invite", adminRevokeEscalatedInvite);
      const adminRevokeMemberInvite = await f.send("/p/p/invites/revoke", {
        token: admin.token,
        json: { inviteId: memberInviteId },
      });
      expect(adminRevokeMemberInvite.status).toBe(200);
      expect(jsonOf(adminRevokeMemberInvite.text).value).toEqual({
        revoked: true,
      });

      await f.addOrgOwner("user_OrgOwner");
      for (const protectedSubject of [owner.subject, "user_OrgOwner"]) {
        const denied = await f.send("/p/p/members/revoke", {
          token: admin.token,
          json: { issuer: ISSUER, subject: protectedSubject },
        });
        expectDenied(protectedSubject, denied);
      }

      const adminRevokesViewer = await f.send("/p/p/members/revoke", {
        token: admin.token,
        json: { issuer: ISSUER, subject: viewer.subject },
      });
      expect(adminRevokesViewer.status).toBe(200);
      const revocation = jsonOf(adminRevokesViewer.text).value as {
        readonly member?: { readonly approver?: unknown };
        readonly devices?: {
          readonly ok?: unknown;
          readonly value?: { readonly revoked?: unknown };
        };
      };
      expect(typeof revocation.member?.approver).toBe("string");
      expect(revocation.devices?.ok).toBe(true);
      expect(Array.isArray(revocation.devices?.value?.revoked)).toBe(true);
      const viewerAfterRevoke = await command(
        f.send,
        viewer,
        `${backend}-viewer-after-revoke`,
        "issue.list",
        {},
      );
      expect(viewerAfterRevoke.status).toBe(401);

      const bootstrapInvite = await f.send("/p/p/invites", {
        token: owner.token,
        json: { role: "member" },
      });
      expect(bootstrapInvite.status).toBe(201);
      const bootstrapUrl = jsonOf(bootstrapInvite.text).value?.url;
      await f.redeem(
        String(bootstrapUrl).split("#")[1]!,
        "user_BootstrapOwner",
      );
      const bootstrapRevoke = await f.send("/p/p/members/revoke", {
        token: admin.token,
        json: { issuer: ISSUER, subject: "user_BootstrapOwner" },
      });
      expectDenied("user_BootstrapOwner", bootstrapRevoke);

      const ownerRevokesAdmin = await f.send("/p/p/members/revoke", {
        token: owner.token,
        json: { issuer: ISSUER, subject: admin.subject },
      });
      expect(ownerRevokesAdmin.status).toBe(200);

      const syncMember = await enroll(f, "member", "SyncMember");
      await f.revokeMemberDirect(syncMember.subject);
      expectDenied("sync", await f.sync(syncMember.token));
    } finally {
      await f.close();
    }
  }, 30_000);
}
test("serve member revocation survives a device-token revocation failure", async () => {
  const db = makeDatabase();
  const host = createV3Host({
    env: { CLERK_ISSUER: ISSUER, FORGE_OWNER_SUBJECT: "user_BootstrapOwner" },
  });
  const seal = "A".repeat(43);
  const now = Date.now();
  const call = (route: string, input: unknown): V3Call => ({
    project: "p",
    route,
    state: false,
    body: JSON.stringify(input),
    db,
    seal,
    auth: { kind: "admin" },
    now,
    method: "POST",
    search: "",
    presented: undefined,
  });
  try {
    const provisioned = await host.handler(call("provision", {}));
    expect(provisioned.status).toBe(200);
    for (const statement of DIRECTORY_SCHEMA) db.run(statement);
    const minted = await mintInvite(db, "p", "member", day, now);
    const member = await redeemInvite(
      db,
      minted.secret,
      { issuer: ISSUER, subject: "user_RevocationFailureTarget" },
      now,
    );
    expect(member).not.toBeUndefined();
    const issued = await host.handler(
      call("devices", {
        device: "revocation-target",
        session: "session-target",
        ttlMs: day,
        approver: member!.approver,
      }),
    );
    expect(issued.status).toBe(200);
    const row = db.get(`SELECT mac FROM ${V3_TOKENS}`);
    expect(row).not.toBeUndefined();
    const mac = String(row!.mac);
    db.run(`UPDATE ${V3_TOKENS} SET mac=?`, [
      `${mac.slice(0, -1)}${mac.endsWith("0") ? "1" : "0"}`,
    ]);
    const reply = await host.handler(
      call("members/revoke", {
        issuer: ISSUER,
        subject: "user_RevocationFailureTarget",
      }),
    );
    expect(reply.status).toBe(200);
    const value = (reply.body as { value: unknown }).value as {
      member: { approver: string };
      devices: { ok: boolean; error?: { code?: string } };
    };
    expect(value.member.approver).toBe(member!.approver);
    expect(value.devices.ok).toBe(false);
    expect(value.devices.error?.code).toBe("UNAVAILABLE");
    expect(
      memberRole(db, "p", ISSUER, "user_RevocationFailureTarget"),
    ).toBeUndefined();
  } finally {
    await host.close();
    db.close();
  }
}, 30_000);

test("serve bootstraps the same device once and keeps the existing role on repeat or upgrade", async () => {
  const f = await serveBackend();
  try {
    await provision(f.send);
    const subject = "user_First";
    const token = await issue(f, subject);
    const actor = { subject, token, role: "viewer" } as const;
    const read = (id: string) => command(f.send, actor, id, "issue.list", {});
    const secret = await inviteSecret(f, "viewer");
    const inventory = async () =>
      (await f.send("/p/p/devices", { token: ADMIN_TOKEN })).text;
    const before = await inventory();
    expectDenied("before", await read("before"));
    const other = "user_Second";
    const accept = async (key: string) => {
      const reply = await redeem(f, token, subject, key);
      expect(reply.status).toBe(200);
      expect(jsonOf(reply.text).value).toEqual({
        project: "p",
        role: "viewer",
      });
    };
    await accept(secret);
    expect(await inventory()).toBe(before);
    expect((await read("after")).status).toBe(200);
    const usage = async () =>
      (await f.send("/p/p/invites", { token: ADMIN_TOKEN })).text;
    const used = await usage();
    await accept(secret);
    expect(await usage()).toBe(used);
    const second = await issue(f, other);
    expectDenied("replay", await redeem(f, second, other, secret));
    const higher = await inviteSecret(f, "admin");
    await accept(higher);
    expect(jsonOf((await redeem(f, second, other, higher)).text).value).toEqual(
      { project: "p", role: "admin" },
    );
  } finally {
    await f.close();
  }
}, 30000);

test("serve rejects forged identities, owner, wrong project, invalid credentials and secret leakage without spending", async () => {
  let now = Date.now();
  const f = await serveBackend(() => now);
  try {
    await provision(f.send);
    expect(
      (await f.send("/p/q/provision", { token: ADMIN_TOKEN, json: {} })).status,
    ).toBe(200);
    const secret = await inviteSecret(f, "member");
    const subject = "user_Target";
    const token = await issue(f, subject);
    const json = { issuer: ISSUER, subject, secret };
    const path = "/p/p/invites/redeem";
    for (const reply of [
      await f.send(path + "?secret=" + secret, { token, json }),
      await f.send(path, { token, json: { ...json, role: "owner" } }),
    ]) {
      expect(reply.status).toBe(400);
      expect(reply.text).not.toContain(secret);
    }
    expect((await f.send(path, { json })).status).toBe(401);
    expectDenied(
      "wrong project",
      await redeem(f, await issue(f, subject, "q"), subject, secret, "q"),
    );
    expectDenied("mismatch", await redeem(f, token, "user_Other", secret));
    expectDenied(
      "bare",
      await redeem(f, await issue(f, "bare", "p", false), subject, secret),
    );
    const owner = "user_BootstrapOwner";
    const ownerToken = await issue(f, owner);
    expectDenied("owner", await redeem(f, ownerToken, owner, secret));
    expect((await f.send("/p/p/members", { token: ownerToken })).status).toBe(
      200,
    );
    const expired = await issue(f, "expired", "p", true, 1000);
    now += 1001;
    expect((await redeem(f, expired, "expired", secret)).status).toBe(401);
    const revoked = await issue(f, "revoked");
    expect(
      (
        await f.send("/p/p/revoke", {
          token: ADMIN_TOKEN,
          json: {
            approver: await approverOf({ issuer: ISSUER, subject: "revoked" }),
          },
        })
      ).status,
    ).toBe(200);
    expect((await redeem(f, revoked, "revoked", secret)).status).toBe(401);
    expect((await redeem(f, token, subject, secret)).status).toBe(200);
  } finally {
    await f.close();
  }
}, 30000);

test("serve preserves active membership for expired and revoked invites without spending either", async () => {
  let now = Date.now();
  const f = await serveBackend(() => now);
  try {
    await provision(f.send);
    const expired = await inviteSecret(f, "admin");
    now += day + 1;
    const member = await enroll(f, "viewer");
    const minted = await f.send("/p/p/invites", {
      token: ADMIN_TOKEN,
      json: { role: "admin" },
    });
    const value = jsonOf(minted.text).value!;
    expect(
      (
        await f.send("/p/p/invites/revoke", {
          token: ADMIN_TOKEN,
          json: { inviteId: value.inviteId },
        })
      ).status,
    ).toBe(200);
    const other = await issue(f, "other");
    const list = async () =>
      (await f.send("/p/p/invites", { token: ADMIN_TOKEN })).text;
    const before = await list();
    for (const secret of [expired, String(value.url).split("#")[1]!]) {
      expectDenied("inactive", await redeem(f, other, "other", secret));
      const reply = await redeem(f, member.token, member.subject, secret);
      expect(reply.status).toBe(200);
      expect(jsonOf(reply.text).value).toEqual({
        project: "p",
        role: "viewer",
      });
    }
    expect(await list()).toBe(before);
  } finally {
    await f.close();
  }
}, 30000);

const streamItem = {
  scope: "project",
  block: "io.example/test",
  name: "notes",
  kind: "record",
  sequence: 1,
  key: "a",
  base: 0,
  body: '"winner"',
};
const appendPath = "/p/p/streams/append";
const readPath = "/p/p/streams/read";

test("disabled streams match unknown routes before opening a project", async () => {
  const f = await serveBackend();
  try {
    const input = { token: ADMIN_TOKEN, json: {} };
    const unknown = await f.send("/p/p/not/known", input);
    expect(unknown.status).toBe(404);
    for (const path of [appendPath, readPath]) {
      const reply = await f.send(path, input);
      expect([reply.status, reply.text]).toEqual([
        unknown.status,
        unknown.text,
      ]);
    }
    expect(f.opened()).toBe(0);
  } finally {
    await f.close();
  }
}, 10000);

test("streams bind project, device, author, write permission and owner-only user data", async () => {
  const f = await serveBackend(Date.now, true);
  try {
    await provision(f.send);
    const subject = "user_BootstrapOwner";
    const token = await issue(f, subject);
    const viewer = await enroll(f, "viewer");
    const bare = await issue(f, "bare", "p", false);
    const json = { items: [streamItem] };
    await f.send("/p/q/provision", { token: ADMIN_TOKEN, json: {} });
    for (const path of [appendPath, readPath]) {
      expect((await f.send(path, { json })).status).toBe(401);
      expect(
        (await f.send(path.replace("/p/p/", "/p/q/"), { token, json })).status,
      ).toBe(401);
    }
    expectDenied(
      "viewer",
      await f.send(appendPath, { token: viewer.token, json }),
    );
    for (const extra of [
      { device: "other" },
      { author: "other" },
      { project: "q" },
    ]) {
      for (const forged of [
        { ...json, ...extra },
        { items: [{ ...streamItem, ...extra }] },
      ])
        expect((await f.send(appendPath, { token, json: forged })).status).toBe(
          400,
        );
    }
    const personal = {
      items: [
        { ...streamItem, scope: "user", sequence: 2, body: '"personal"' },
      ],
    };
    expectDenied(
      "unattributed",
      await f.send(appendPath, { token: bare, json: personal }),
    );
    const first = await f.send(appendPath, { token, json });
    expect(first.status).toBe(200);
    expect((await f.send(appendPath, { token, json })).text).toBe(first.text);
    expect((await f.send(appendPath, { token, json: personal })).status).toBe(
      200,
    );
    const page = await f.send(readPath, { token, json: { txSeq: 2 } });
    expect(jsonOf(page.text).value?.changes).toMatchObject([
      {
        item: {
          device: "dev-" + subject,
          author: await approverOf({ issuer: ISSUER, subject }),
        },
      },
      { item: { scope: "user" } },
    ]);
    const visible = await f.send(readPath, { token: viewer.token, json: {} });
    expect(visible.status).toBe(200);
    expect(visible.text).not.toContain("personal");
    expect(jsonOf(visible.text).value?.changes).toHaveLength(1);
  } finally {
    await f.close();
  }
}, 10000);

test("streams bound malformed requests and pages, redact conflicts and expose lag and restart", async () => {
  const f = await serveBackend(Date.now, true);
  try {
    await provision(f.send);
    const token = await issue(f, "owner", "p", false);
    const append = (items: unknown[]) =>
      f.send(appendPath, { token, json: { items } });
    const read = (json: unknown) => f.send(readPath, { token, json });
    for (const body of [
      "broken",
      '"' + "x".repeat(32768) + '"',
      "[".repeat(65) + "0" + "]".repeat(65),
      "x".repeat(524288),
    ]) {
      expect((await append([{ ...streamItem, body }])).status).toBe(400);
    }
    for (const items of [
      [],
      [null],
      [{ ...streamItem, kind: "log", key: "x".repeat(262144) }],
      Array(65).fill(streamItem),
    ])
      expect((await append(items)).status).toBe(400);
    for (const input of [
      { txSeq: -1 },
      { since: { epoch: "", txSeq: 1.5 } },
      { x: Array(100001).fill(0) },
    ])
      expect((await read(input)).status).toBe(400);
    const behind = await read({ txSeq: 1 });
    expect(behind.status).toBe(409);
    expect(behind.text).toContain("behind");
    expect((await append([streamItem])).status).toBe(200);
    const since = jsonOf((await read({})).text).value?.next;
    const conflict = await append([
      { ...streamItem, sequence: 2, key: "b", body: '"unrelated"' },
      { ...streamItem, sequence: 3, body: '"loser"' },
    ]);
    expect(conflict.status).toBe(409);
    expect(JSON.parse(conflict.text)).toEqual({
      ok: false,
      error: {
        code: "REVISION_CONFLICT",
        message: "Stream revision conflict",
        retry: "never",
        revision: 1,
        body: streamItem.body,
      },
    });
    expect(
      (
        await append([
          { ...streamItem, sequence: 2, base: 1, deleted: true, body: "null" },
        ])
      ).status,
    ).toBe(200);
    const first = JSON.parse(
      String(f.db().get("SELECT item FROM stream_changes WHERE txSeq=1")?.item),
    ) as { device: string; author: string };
    const more = Array.from({ length: 10 }, (_, i) => ({
      ...streamItem,
      scope: "project" as const,
      kind: "record" as const,
      device: first.device,
      author: first.author,
      key: "k" + i,
      sequence: i + 3,
      body: '"' + "x".repeat(30000) + '"',
    }));
    const moreBytes = more.reduce(
      (sum, item) => sum + Buffer.byteLength(JSON.stringify(item)),
      0,
    );
    appendStreams(f.db(), { FORGE_HOME_STREAMS: "1" }, more, {
      ...STREAM_LIMITS,
      changeBytes: moreBytes,
    });
    expect(jsonOf((await read({ since })).text).value).toEqual({
      restart: true,
      tombstoneWatermarkSeq: 2,
    });
    const page = jsonOf((await read({ txSeq: 12 })).text).value;
    expect(page?.more).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(
      256 * 1024,
    );
    expect(jsonOf((await read({ since: page?.next })).text).value?.more).toBe(
      false,
    );
  } finally {
    await f.close();
  }
}, 10000);

test("streams refuse appends while held, restored, or stopped and survive migration between two homes", async () => {
  const f = await serveBackend(Date.now, true);
  try {
    await provision(f.send);
    const token = await issue(f, "owner", "p", false);
    const append = (items: unknown[], project = "p", bearer = token) =>
      f.send(`/p/${project}/streams/append`, {
        token: bearer,
        json: { items },
      });
    const read = (json: unknown, project = "p", bearer = token) =>
      f.send(`/p/${project}/streams/read`, { token: bearer, json });
    const hold = (action: "hold" | "release") =>
      f.send("/p/p/hold", { token: ADMIN_TOKEN, json: { action } });

    expect((await hold("hold")).status).toBe(200);
    const heldEmpty = await append([streamItem]);
    expect(heldEmpty.status).toBe(409);
    expect(JSON.parse(heldEmpty.text)).toEqual({
      ok: false,
      error: {
        code: "INPUT_CONFLICT",
        message: "The project is held for migration",
        retry: "never",
      },
    });
    expect(
      f.db("p").get("SELECT 1 FROM sqlite_schema WHERE name='stream_home'"),
    ).toBeUndefined();
    expect((await read({})).status).toBe(200);

    expect((await hold("release")).status).toBe(200);
    expect((await append([streamItem])).status).toBe(200);
    await f.checkpoint("p");
    expect((await hold("hold")).status).toBe(200);

    const exported = await f.send("/p/p/export", {
      token: ADMIN_TOKEN,
      json: { projectIdentity: "5a6b7c8d-9e0f-4a1b-8c2d-3e4f5a6b7c8d" },
    });
    expect(exported.status).toBe(200);
    const archive = jsonOf(exported.text).value as {
      manifest: unknown;
      pin: string;
      pages: Record<string, unknown>[];
    };

    const afterExport = await append([
      { ...streamItem, sequence: 2, base: 1, body: '"lost"' },
    ]);
    expect(afterExport.status).toBe(409);
    expect(jsonOf(afterExport.text).error?.message).toBe(
      "The project is held for migration",
    );
    expect(jsonOf((await read({})).text).value?.changes).toHaveLength(1);

    for (const [page, member] of archive.pages.entries()) {
      const restored = await f.send("/p/q/restore", {
        token: ADMIN_TOKEN,
        ...(page === 0
          ? { headers: { "x-forge-manifest-digest": archive.pin } }
          : {}),
        json: {
          page,
          ...member,
          ...(page === 0 ? { manifest: archive.manifest } : {}),
        },
      });
      expect(restored.status).toBe(200);
    }

    const targetToken = await issue(f, "owner", "q", false);
    const inactive = await append(
      [{ ...streamItem, sequence: 2, base: 1, body: '"inactive"' }],
      "q",
      targetToken,
    );
    expect(inactive.status).toBe(409);
    expect(JSON.parse(inactive.text)).toEqual({
      ok: false,
      error: {
        code: "INPUT_CONFLICT",
        message: "The restored project is stopped",
        retry: "never",
      },
    });
    const targetRead = await read({}, "q", targetToken);
    expect(targetRead.status).toBe(200);
    expect(jsonOf(targetRead.text).value?.changes).toMatchObject([
      { item: { body: streamItem.body } },
    ]);

    const verified = await f.send("/p/q/restore/verify", {
      token: ADMIN_TOKEN,
    });
    expect(verified.status).toBe(200);
    const activationDigest = String(
      jsonOf(verified.text).value?.activationDigest,
    );
    const promoted = await f.send("/p/q/restore/promote", {
      token: ADMIN_TOKEN,
      json: { activationDigest },
    });
    expect(promoted.status).toBe(200);

    const stoppedReply = await append(
      [{ ...streamItem, sequence: 2, base: 1, body: '"stopped"' }],
      "q",
      targetToken,
    );
    expect(stoppedReply.status).toBe(409);
    expect(JSON.parse(stoppedReply.text)).toEqual({
      ok: false,
      error: {
        code: "INPUT_CONFLICT",
        message: "The project is stopped",
        retry: "never",
      },
    });
    expect((await read({}, "q", targetToken)).status).toBe(200);
    expect(
      jsonOf((await read({}, "q", targetToken)).text).value?.changes,
    ).toHaveLength(1);

    await f.checkpoint("q");
    expect(
      (
        await f.send("/p/q/restore/resume", {
          token: ADMIN_TOKEN,
          json: { activationDigest },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await append(
          [{ ...streamItem, sequence: 2, base: 1, body: '"after-resume"' }],
          "q",
          targetToken,
        )
      ).status,
    ).toBe(200);
    expect(
      jsonOf((await read({}, "q", targetToken)).text).value?.changes,
    ).toHaveLength(2);

    expect((await hold("release")).status).toBe(200);
    expect(
      (await append([{ ...streamItem, sequence: 2, base: 1, body: '"again"' }]))
        .status,
    ).toBe(200);
  } finally {
    await f.close();
  }
}, 30000);

test("streams keep rootless homes open, cap read bodies, map size limits and reject delete bodies", async () => {
  const f = await serveBackend(Date.now, true);
  try {
    await provision(f.send);
    const token = await issue(f, "owner", "p", false);
    const append = (items: unknown[]) =>
      f.send(appendPath, { token, json: { items } });
    const read = (json: unknown) => f.send(readPath, { token, json });

    const fullSince = {
      since: {
        epoch: "00000000-0000-4000-8000-000000000000",
        txSeq: Number.MAX_SAFE_INTEGER,
        rebuildingFrom: Number.MAX_SAFE_INTEGER,
      },
      txSeq: 0,
    };
    expect((await read(fullSince)).status).toBe(200);
    expect((await read({ txSeq: 0, pad: "x".repeat(8192) })).status).toBe(400);

    expect((await append([streamItem])).status).toBe(200);
    const paddedDelete = await append([
      { ...streamItem, sequence: 2, base: 1, deleted: true, body: '"big"' },
    ]);
    expect(paddedDelete.status).toBe(400);
    const spaceDelete = await append([
      { ...streamItem, sequence: 2, base: 1, deleted: true, body: " null " },
    ]);
    expect(spaceDelete.status).toBe(400);

    f.db("p").run("UPDATE stream_home SET bytes=?", [
      STREAM_LIMITS.changeBytes,
    ]);
    const overLimit = await append([
      { ...streamItem, sequence: 2, key: "b", base: 0 },
    ]);
    expect(overLimit.status).toBe(503);
    expect(jsonOf(overLimit.text).error?.code).toBe("STORAGE_LIMIT_EXCEEDED");

    const rootlessDb = makeDatabase();
    const rootlessHost = createV3Host({
      env: {
        CLERK_ISSUER: ISSUER,
        FORGE_OWNER_SUBJECT: "user_BootstrapOwner",
        FORGE_HOME_STREAMS: "1",
      },
    });
    try {
      const seal = "A".repeat(43);
      const now = Date.now();
      const issued = await rootlessHost.tokens.issue(
        rootlessDb,
        seal,
        { device: "rootless-dev", session: "s1", ttlMs: day },
        now,
      );
      rootlessDb.exec("DROP TABLE cloud_v3_root");
      expect(
        rootlessDb.get(
          "SELECT 1 FROM sqlite_schema WHERE name='cloud_v3_root'",
        ),
      ).toBeUndefined();
      const reply = await rootlessHost.handler({
        project: "r",
        route: "streams/append",
        state: false,
        body: JSON.stringify({ items: [streamItem] }),
        db: rootlessDb,
        seal,
        auth: {
          kind: "device",
          tokenId: issued.tokenId,
          device: issued.device,
          session: issued.session,
          expiresAt: issued.expiresAt,
        },
        now,
        method: "POST",
        search: "",
        presented: issued.token,
      });
      expect(reply.status).toBe(200);
    } finally {
      await rootlessHost.close();
      rootlessDb.close();
    }
  } finally {
    await f.close();
  }
}, 10000);
