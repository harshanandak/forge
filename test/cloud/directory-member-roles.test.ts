import { Database } from "bun:sqlite";
import { timingSafeEqual } from "node:crypto";
import { expect, test } from "bun:test";
import { createClerkMcpPort } from "../../cloud/src/adapters/clerk-mcp/index.ts";
import { Directory } from "../../cloud/src/adapters/workers-oauth/directory.ts";
import {
  DIRECTORY_SCHEMA,
  addOrgMember,
  bindOrgProject,
  createOrg,
  durableDirectory,
  memberRoles,
  mintInvite,
  redeemInvite,
  revokeMember,
} from "../../cloud/src/auth/directory.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { createWorker } from "../../cloud/src/worker.ts";
import { browserStorage } from "./browser-storage.fixture.ts";
import { rsaFixture } from "./clerk-mcp.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const timeout = 30_000;
const FRONTEND = "https://clerk.example.com";
const ORIGIN = "https://w.example";
const RESOURCE = `${ORIGIN}/mcp`;
const publishableKey = `pk_test_${btoa("clerk.example.com$").replaceAll("=", "")}`;

function directoryFixture() {
  const raw = new Database(":memory:");
  const { storage } = browserStorage(raw);
  const db = writableStore(storage);
  storage.transactionSync(() => {
    for (const statement of DIRECTORY_SCHEMA) db.run(statement);
  });
  const object = new Directory({ storage });
  return { raw, storage, db, object };
}

test(
  "memberRoles resolves direct and org-inherited roles in batch while preserving direct revocation",
  async () => {
    const { raw, db } = directoryFixture();
    try {
      const now = 1_700_000_000_000;
      const identity = { issuer: FRONTEND, subject: "user_batch" };
      const org = createOrg(db, "acme", now);
      await addOrgMember(db, org.orgId, identity, "admin", now);
      bindOrgProject(db, org.orgId, "org-only", now);
      bindOrgProject(db, org.orgId, "direct-override", now);
      bindOrgProject(db, org.orgId, "direct-revoked", now);

      const inviteViewer = await mintInvite(
        db,
        "direct-override",
        "viewer",
        86_400_000,
        now,
      );
      await redeemInvite(db, inviteViewer.secret, identity, now + 1);

      const inviteRevoked = await mintInvite(
        db,
        "direct-revoked",
        "member",
        86_400_000,
        now,
      );
      await redeemInvite(db, inviteRevoked.secret, identity, now + 1);
      revokeMember(db, "direct-revoked", FRONTEND, "user_batch", now + 2);

      const inviteSolo = await mintInvite(
        db,
        "solo",
        "member",
        86_400_000,
        now,
      );
      await redeemInvite(db, inviteSolo.secret, identity, now + 1);

      const resolved = memberRoles(
        db,
        [
          "org-only",
          "direct-override",
          "direct-revoked",
          "solo",
          "unassigned",
          "solo",
        ],
        FRONTEND,
        "user_batch",
      );
      expect(Object.fromEntries(resolved)).toEqual({
        "org-only": "admin",
        "direct-override": "viewer",
        solo: "member",
      });
    } finally {
      raw.close();
    }
  },
  timeout,
);

test(
  "unified /mcp batches N admitted project lookups into 1 Directory DO RPC and falls back on 404",
  async () => {
    const { raw, db, object } = directoryFixture();
    try {
      const now = 1_700_000_000_000;
      const identity = { issuer: FRONTEND, subject: "user_member" };
      for (const project of ["p1", "p3", "p5"]) {
        const invite = await mintInvite(
          db,
          project,
          project === "p3" ? "viewer" : "member",
          86_400_000,
          now,
        );
        await redeemInvite(db, invite.secret, identity, now + 1);
      }

      const calls: string[] = [];
      const namespace = {
        idFromName: (name: string) => name,
        get: () => ({
          fetch: (request: Request) => {
            const url = new URL(request.url);
            calls.push(`${request.method} ${url.pathname}`);
            return object.fetch(request);
          },
        }),
      };

      const { pem, sign } = await rsaFixture();
      const port = createClerkMcpPort(publishableKey, "sk_test_x", {
        jwtKey: pem,
      });
      const worker = createWorker(undefined, undefined, false, () => port);
      const token = await sign({ aud: RESOURCE, sub: "user_member" });

      const response = await worker.fetch(
        new Request(RESOURCE, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "list_projects", arguments: {} },
          }),
        }),
        {
          FORGE_CLOUD_PROJECT: "p1",
          FORGE_V3_PROJECTS: "p1,p2,p3,p4,p5",
          CLERK_PUBLISHABLE_KEY: publishableKey,
          CLERK_SECRET_KEY: "fixture-secret",
          CLERK_ISSUER: FRONTEND,
          CLERK_REDIRECT_URI: `${ORIGIN}/callback`,
          FORGE_OWNER_SUBJECT: "user_owner",
          DIRECTORY: namespace,
          PROJECTS: {
            idFromName: (name: string) => name,
            get: () => ({
              fetch: () => Promise.resolve(Response.json({ ok: true })),
            }),
          },
        },
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        result: { structuredContent: { projects: string[] } };
      };
      expect(body.result.structuredContent.projects).toEqual([
        "p1",
        "p3",
        "p5",
      ]);
      expect(calls).toEqual(["POST /member-roles"]);

      const legacyCalls: string[] = [];
      const legacy = durableDirectory({
        idFromName: (name: string) => name,
        get: () => ({
          fetch: (request: Request) => {
            const url = new URL(request.url);
            legacyCalls.push(`${request.method} ${url.pathname}`);
            if (url.pathname === "/member-roles")
              return Promise.resolve(
                Response.json(
                  {
                    ok: false,
                    error: {
                      code: "UNKNOWN_COMMAND",
                      message: "No such directory route",
                      retry: "never",
                    },
                  },
                  { status: 404 },
                ),
              );
            return object.fetch(request);
          },
        }),
      });
      const fallback = await legacy.memberRoles!(
        ["p1", "p2", "p3"],
        FRONTEND,
        "user_member",
      );
      expect(Object.fromEntries(fallback)).toEqual({
        p1: "member",
        p3: "viewer",
      });
      expect(legacyCalls).toEqual([
        "POST /member-roles",
        "GET /member",
        "GET /member",
        "GET /member",
      ]);
    } finally {
      raw.close();
    }
  },
  timeout,
);

test(
  "memberRoles chunks SQL queries under 100 bound params and client requests at 256 projects",
  async () => {
    const { raw, storage, db, object } = directoryFixture();
    try {
      const now = 1_700_000_000_000;
      const identity = { issuer: FRONTEND, subject: "user_many" };
      const org = createOrg(db, "big-org", now);
      await addOrgMember(db, org.orgId, identity, "member", now);
      const projects = Array.from({ length: 270 }, (_, i) => `proj-${i + 1}`);
      for (const target of ["proj-1", "proj-150", "proj-270"])
        bindOrgProject(db, org.orgId, target, now);

      const runSql = storage.sql.exec.bind(storage.sql);
      let maxParams = 0;
      storage.sql.exec = (statement, ...bindings) => {
        maxParams = Math.max(maxParams, bindings.length);
        return runSql(statement, ...bindings);
      };

      const batchCalls: string[] = [];
      const client = durableDirectory({
        idFromName: (name: string) => name,
        get: () => ({
          fetch: (request: Request) => {
            const url = new URL(request.url);
            batchCalls.push(`${request.method} ${url.pathname}`);
            return object.fetch(request);
          },
        }),
      });

      const resolved = await client.memberRoles!(
        projects,
        FRONTEND,
        "user_many",
      );
      expect(maxParams).toBeLessThanOrEqual(100);
      expect(batchCalls).toEqual(["POST /member-roles", "POST /member-roles"]);
      expect(Object.fromEntries(resolved)).toEqual({
        "proj-1": "member",
        "proj-150": "member",
        "proj-270": "member",
      });
    } finally {
      raw.close();
    }
  },
  timeout,
);
