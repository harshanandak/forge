import { timingSafeEqual } from "node:crypto";
import { expect, setDefaultTimeout, test } from "bun:test";
import type { DeviceBrowserOptions } from "../../cloud/src/auth/device-browser.ts";
import type { DirectoryPort } from "../../cloud/src/auth/directory.ts";
import { Project } from "../../cloud/src/project.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { approverOf } from "../../cloud/src/tokens.ts";
import { issueV3Token } from "../../cloud/src/v3-tokens.ts";
import type { IdentityClaims } from "../../src/ports/identity.ts";
import { testIdentityVerifier } from "../contract/lib/identity-verifier.ts";
import { guardFixture } from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

setDefaultTimeout(30_000);

const ORIGIN = "https://fixture.example";
const env = {
  FORGE_CLOUD_PROJECT: "a",
  FORGE_CLOUD_ID_PREFIX: "forge",
  DEVICE_LOGIN_HMAC_KEY: Buffer.alloc(32, 7).toString("base64url"),
  CLERK_ISSUER: "https://clerk.example",
  FORGE_OWNER_SUBJECT: "user_Owner1",
  CLERK_CLIENT_ID: "client",
  CLERK_REDIRECT_URI: `${ORIGIN}/callback`,
  FORGE_API_RESOURCE: ORIGIN,
  OAUTH_TIMEOUT_MS: "5000",
};
const unusedDirectory = () =>
  Promise.reject(new Error("portal test does not use the directory"));
const directory: DirectoryPort = {
  mintInvite: unusedDirectory,
  listInvites: unusedDirectory,
  revokeInvite: unusedDirectory,
  redeemInvite: unusedDirectory,
  isMember: unusedDirectory,
  listMembers: unusedDirectory,
  revokeMember: unusedDirectory,
};
const ownerClaims = (now: number) => ({
  issuer: env.CLERK_ISSUER,
  subject: env.FORGE_OWNER_SUBJECT,
  audience: env.CLERK_CLIENT_ID,
  expiresAt: now + 3_600_000,
  authenticatedAt: now - 1_000,
});
const browser: DeviceBrowserOptions = {
  upstream: {
    begin: (state) =>
      Promise.resolve(`https://clerk.example/oauth/authorize?s=${state}`),
    verify: async (request, now) => {
      const proof = new URL(request.url).searchParams.get("proof") ?? "";
      const known: [string, IdentityClaims][] =
        proof === "owner" ? [[proof, ownerClaims(now)]] : [];
      const result = await testIdentityVerifier(new Map(known)).verify(
        proof,
        env.CLERK_CLIENT_ID,
        now,
      );
      return {
        ...result,
        ...(result.ok ? { verifiedAudience: result.identity.audience } : {}),
      };
    },
  },
  redemption: {
    claimOnce: () => Promise.resolve(true),
  },
  directory,
};

type Fixture = ReturnType<typeof guardFixture>;
interface Reply {
  status: number;
  text: string;
  headers: Headers;
}

const productionProject = (f: Fixture) =>
  new Project({ ...f.context, testV3: false }, f.env, browser);

const outcome = (text: string): string | undefined =>
  /<code[^>]*\bclass="result"[^>]*>([^<]+)<\/code>/.exec(text)?.[1] ??
  (text.startsWith("{")
    ? (JSON.parse(text) as { error?: { code?: string } }).error?.code
    : undefined);

const replyOf = async (response: Response): Promise<Reply> => ({
  status: response.status,
  text: await response.text(),
  headers: response.headers,
});

const getPage = (project: Project, path: string, cookie?: string) =>
  project
    .fetch(
      new Request(`${ORIGIN}${path}`, {
        ...(cookie === undefined ? {} : { headers: { cookie } }),
      }),
    )
    .then(replyOf);

const signIn = async (project: Project) => {
  const started = await project.fetch(
    new Request(`${ORIGIN}/login`, {
      method: "POST",
      headers: { origin: ORIGIN, "cf-connecting-ip": "203.0.113.1" },
      body: "",
    }),
  );
  expect(started.status).toBe(302);
  const state = new URL(started.headers.get("location")!).searchParams.get(
    "s",
  )!;
  const bind = started.headers.get("set-cookie")!.split(";")[0]!;
  const callback = await project.fetch(
    new Request(
      `${ORIGIN}/callback?${new URLSearchParams({ state, code: "clerk-code", proof: "owner" })}`,
      { headers: { cookie: bind } },
    ),
  );
  expect(callback.status).toBe(303);
  return callback.headers.get("set-cookie")!.split(";")[0]!;
};

const revokePortal = (project: Project, id: string, cookie: string) =>
  project
    .fetch(
      new Request(`${ORIGIN}/portal/revoke`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: ORIGIN,
          cookie,
        },
        body: new URLSearchParams({ id, confirm: "yes" }).toString(),
      }),
    )
    .then(replyOf);

const postInvite = (project: Project) =>
  project
    .fetch(
      new Request(`${ORIGIN}/invite`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: ORIGIN,
          "cf-connecting-ip": "203.0.113.1",
        },
        body: new URLSearchParams({ secret: "a".repeat(43) }).toString(),
      }),
    )
    .then(replyOf);

const provisionV2 = async (project: Project, f: Fixture) => {
  const response = await project.fetch(
    f.request("devices", { device: "seed", ttlMs: 60_000 }),
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ ok: true });
};

const provisionV3 = async (project: Project, f: Fixture) => {
  const response = await project.fetch(f.request("provision", {}));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ ok: true });
};

test("a production-selected v3 project answers portal and invite routes as v2 does", async () => {
  const v2Fixture = guardFixture({ ...env, FORGE_V3_PROJECTS: "deselected" });
  using _v2Db = v2Fixture.db;
  const v2Project = productionProject(v2Fixture);
  await provisionV2(v2Project, v2Fixture);
  const v3Fixture = guardFixture(env);
  using _v3Db = v3Fixture.db;
  const v3Project = productionProject(v3Fixture);
  await provisionV3(v3Project, v3Fixture);

  const portalV2 = await getPage(v2Project, "/portal");
  const portalV3 = await getPage(v3Project, "/portal");
  expect([
    portalV3.status,
    portalV3.headers.get("location"),
    portalV3.headers.get("content-type"),
  ]).toEqual([
    portalV2.status,
    portalV2.headers.get("location"),
    portalV2.headers.get("content-type"),
  ]);
  expect([
    portalV3.status,
    portalV3.headers.get("location"),
    portalV3.headers.get("content-type"),
  ]).toEqual([303, "/login", "text/html; charset=utf-8"]);

  const inviteV2 = await getPage(v2Project, "/invite");
  const inviteV3 = await getPage(v3Project, "/invite");
  expect([
    inviteV3.status,
    outcome(inviteV3.text),
    inviteV3.headers.get("content-type"),
  ]).toEqual([
    inviteV2.status,
    outcome(inviteV2.text),
    inviteV2.headers.get("content-type"),
  ]);
  expect([
    inviteV3.status,
    outcome(inviteV3.text),
    inviteV3.headers.get("content-type"),
  ]).toEqual([400, "invalid_request", "text/html; charset=utf-8"]);

  const postedV2 = await postInvite(v2Project);
  const postedV3 = await postInvite(v3Project);
  expect(postedV3.status).toBe(postedV2.status);
  expect(postedV3.status).toBe(302);
  expect(postedV3.headers.get("location")).toMatch(
    /^https:\/\/clerk\.example\/oauth\/authorize\?s=forge-invite\./,
  );
});

test("a deselected v3 project still refuses portal and invite routes", async () => {
  const f = guardFixture(env);
  using _db = f.db;
  await provisionV3(productionProject(f), f);
  f.restart(false);
  for (const path of ["/portal", "/invite"] as const) {
    const response = await f.fetch(new Request(`${ORIGIN}${path}`));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      ok: false,
      error: { code: "AUTH_FORBIDDEN" },
    });
  }
  const posted = await f.fetch(
    new Request(`${ORIGIN}/invite`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: ORIGIN,
        "cf-connecting-ip": "203.0.113.1",
      },
      body: new URLSearchParams({ secret: "a".repeat(43) }).toString(),
    }),
  );
  expect(posted.status).toBe(403);
  expect(await posted.json()).toMatchObject({
    ok: false,
    error: { code: "AUTH_FORBIDDEN" },
  });
});

test("a production-selected v3 portal lists and revokes the signed-in owner's devices", async () => {
  const f = guardFixture(env);
  using _db = f.db;
  const project = productionProject(f);
  await provisionV3(project, f);
  const identity = {
    issuer: env.CLERK_ISSUER,
    subject: env.FORGE_OWNER_SUBJECT,
  };
  const approver = await approverOf(identity);
  const minted = await issueV3Token(
    writableStore(f.storage),
    f.seal(),
    {
      device: "portal-laptop",
      session: "run-1",
      agent: null,
      harness: null,
      ttlMs: 60_000,
    },
    Date.now(),
    approver,
  );
  const id = String(minted.id);
  const token = String(minted.token);
  const cookie = await signIn(project);

  const portal = await getPage(project, "/portal", cookie);
  expect(portal.status).toBe(200);
  expect(portal.text).toContain("portal-laptop");
  expect(portal.text).toContain(id);

  const revoked = await revokePortal(project, id, cookie);
  expect(revoked.status).toBe(303);
  expect(revoked.headers.get("location")).toBe("/portal");
  const row = f.db
    .query<{ revoked_at: number | null }, [string]>(
      "SELECT revoked_at FROM cloud_v3_tokens WHERE id=?",
    )
    .get(id);
  expect(typeof row?.revoked_at).toBe("number");

  const command = await project.fetch(
    f.request(
      "command",
      {
        op: "issue.create",
        requestId: "portal-create",
        input: { title: "Portal" },
        context: { actor: { kind: "agent", id: "fixture" } },
      },
      { authorization: `Bearer ${token}` },
    ),
  );
  expect(command.status).toBe(401);
  expect(await command.json()).toMatchObject({
    ok: false,
    error: { code: "AUTH_REVOKED" },
  });
});

test("a v3 portal never lists or revokes a device another approver or no approver minted", async () => {
  const f = guardFixture(env);
  using _db = f.db;
  const project = productionProject(f);
  await provisionV3(project, f);
  const mint = async (device: string, approver: string | null) =>
    String(
      (
        await issueV3Token(
          writableStore(f.storage),
          f.seal(),
          {
            device,
            session: `${device}-run`,
            agent: null,
            harness: null,
            ttlMs: 60_000,
          },
          Date.now(),
          approver,
        )
      ).id,
    );
  const own = await mint(
    "owner-laptop",
    await approverOf({
      issuer: env.CLERK_ISSUER,
      subject: env.FORGE_OWNER_SUBJECT,
    }),
  );
  const foreign = await mint(
    "foreign-laptop",
    await approverOf({ issuer: env.CLERK_ISSUER, subject: "user_Other2" }),
  );
  const unowned = await mint("unowned-laptop", null);
  const cookie = await signIn(project);
  const revokedAt = (id: string) =>
    f.db
      .query<{ revoked_at: number | null }, [string]>(
        "SELECT revoked_at FROM cloud_v3_tokens WHERE id=?",
      )
      .get(id)?.revoked_at;

  const portal = await getPage(project, "/portal", cookie);
  expect(portal.status).toBe(200);
  expect(portal.text).toContain(own);
  expect(portal.text).not.toContain(foreign);
  expect(portal.text).not.toContain("foreign-laptop");
  expect(portal.text).not.toContain(unowned);
  expect(portal.text).not.toContain("unowned-laptop");

  for (const id of [foreign, unowned]) {
    const refused = await revokePortal(project, id, cookie);
    expect(refused.status).toBe(400);
    expect(refused.text).toContain("Device not revoked");
    expect(revokedAt(id)).toBeNull();
  }

  expect((await revokePortal(project, own, cookie)).status).toBe(303);
  const after = await getPage(project, "/portal", cookie);
  expect(after.status).toBe(200);
  expect(after.text).not.toContain(own);
  expect(revokedAt(foreign)).toBeNull();
  expect(revokedAt(unowned)).toBeNull();
});

test("a selected project without a v3 root keeps the portal and invite provision gate", async () => {
  const f = guardFixture(env);
  using _db = f.db;
  const project = productionProject(f);
  for (const path of ["/portal", "/invite"] as const) {
    const response = await project.fetch(new Request(`${ORIGIN}${path}`));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      ok: false,
      error: { code: "AUTH_FORBIDDEN" },
    });
  }
});

test("a cold production-selected project still answers the portal after restart", async () => {
  const f = guardFixture(env);
  using _db = f.db;
  await provisionV3(productionProject(f), f);
  const cold = productionProject(f);
  const portal = await getPage(cold, "/portal");
  expect(portal.status).toBe(303);
  expect(portal.headers.get("location")).toBe("/login");
});

test("v3 web-login and invite callbacks reach their handlers", async () => {
  const f = guardFixture(env);
  using _db = f.db;
  const project = productionProject(f);
  await provisionV3(project, f);
  for (const prefix of ["forge-login", "forge-invite"] as const) {
    const response = await project.fetch(
      new Request(`${ORIGIN}/callback?state=${prefix}.${"x".repeat(43)}`),
    );
    expect(response.status).toBe(400);
    expect(outcome(await response.text())).toBe("wrong_state");
  }
});
