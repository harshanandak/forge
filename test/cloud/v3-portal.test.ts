import { timingSafeEqual } from "node:crypto";
import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import type { DeviceBrowserOptions } from "../../cloud/src/auth/device-browser.ts";
import type { DirectoryPort } from "../../cloud/src/auth/directory.ts";
import { Project } from "../../cloud/src/project.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { approverOf } from "../../cloud/src/tokens.ts";
import { issueV3Token } from "../../cloud/src/v3-tokens.ts";
import type { IdentityClaims } from "../../src/ports/identity.ts";
import { testIdentityVerifier } from "../contract/lib/identity-verifier.ts";
import { guardFixture, newKey, noWrites } from "./v3-project.fixture.ts";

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

const UNADMITTED_SELECTORS = ["beta", "a,a"] as const;
const FORGED_SESSION = `__Host-forge_session=${"f".repeat(43)}`;

const projectWithSelector = (
  f: Fixture,
  selector: string,
  options: DeviceBrowserOptions = browser,
) =>
  new Project(
    { ...f.context, testV3: false },
    { ...f.env, FORGE_V3_PROJECTS: selector },
    options,
  );

const postLogout = (project: Project, cookie: string) =>
  project
    .fetch(
      new Request(`${ORIGIN}/logout`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: ORIGIN,
          cookie,
        },
        body: "",
      }),
    )
    .then(replyOf);

const revokeAllPortal = (project: Project, cookie: string) =>
  project
    .fetch(
      new Request(`${ORIGIN}/portal/revoke-all`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: ORIGIN,
          cookie,
        },
        body: new URLSearchParams({ confirm: "yes" }).toString(),
      }),
    )
    .then(replyOf);

const mintOwnerToken = async (f: Fixture, device: string) => {
  const approver = await approverOf({
    issuer: env.CLERK_ISSUER,
    subject: env.FORGE_OWNER_SUBJECT,
  });
  const minted = await issueV3Token(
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
  );
  return { id: String(minted.id), token: String(minted.token) };
};

test("unadmitted bootstrap logout deletes a live session and keeps it refused after the selector is fixed", async () => {
  for (const selector of UNADMITTED_SELECTORS) {
    const f = guardFixture(env);
    using _db = f.db;
    const admitted = productionProject(f);
    await provisionV3(admitted, f);
    const cookie = await signIn(admitted);
    expect((await getPage(admitted, "/portal", cookie)).status).toBe(200);

    const unadmitted = projectWithSelector(f, selector);
    const out = await postLogout(unadmitted, cookie);
    expect(out.status).toBe(303);
    expect(out.headers.get("location")).toBe("/");
    expect(out.headers.get("set-cookie")).toContain("__Host-forge_session=;");
    expect(out.headers.get("set-cookie")).toContain("Max-Age=0");

    const restored = projectWithSelector(f, "a");
    const after = await getPage(restored, "/portal", cookie);
    expect([after.status, after.headers.get("location")]).toEqual([
      303,
      "/login",
    ]);
  }
});

test("unadmitted bootstrap portal revoke and revoke-all revoke owner devices and stay refused after the selector is fixed", async () => {
  for (const selector of UNADMITTED_SELECTORS) {
    const f = guardFixture(env);
    using _db = f.db;
    const admitted = productionProject(f);
    await provisionV3(admitted, f);
    const first = await mintOwnerToken(f, "recovery-one");
    const second = await mintOwnerToken(f, "recovery-two");
    const cookie = await signIn(admitted);

    const unadmitted = projectWithSelector(f, selector);
    const revoked = await revokePortal(unadmitted, first.id, cookie);
    expect([revoked.status, revoked.headers.get("location")]).toEqual([
      303,
      "/portal",
    ]);
    const revokedAll = await revokeAllPortal(unadmitted, cookie);
    expect(revokedAll.status).toBe(200);
    expect(revokedAll.text).toContain("<code>a</code> revoked (1)");

    const restored = projectWithSelector(f, "a");
    for (const [index, token] of [first.token, second.token].entries()) {
      const command = await restored.fetch(
        f.request(
          "command",
          {
            op: "issue.create",
            requestId: `recovery-${selector}-${index}`,
            input: { title: "After revoke" },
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
    }
  }
});

test("unadmitted bootstrap refuses forged or expired recovery cookies with 403 and zero storage writes", async () => {
  for (const selector of UNADMITTED_SELECTORS) {
    const fresh = guardFixture(env);
    using _freshDb = fresh.db;
    const emptyProject = projectWithSelector(fresh, selector);
    for (const run of [
      () => postLogout(emptyProject, FORGED_SESSION),
      () => revokePortal(emptyProject, "0".repeat(16), FORGED_SESSION),
      () => revokeAllPortal(emptyProject, FORGED_SESSION),
    ]) {
      const observed = fresh.observeEffects();
      const reply = await run();
      expect(reply.status).toBe(403);
      expect(JSON.parse(reply.text)).toMatchObject({
        ok: false,
        error: { code: "AUTH_FORBIDDEN" },
      });
      expect(observed()).toEqual(noWrites);
      expect(
        fresh.db
          .query("SELECT name FROM sqlite_schema WHERE type='table'")
          .all(),
      ).toEqual([]);
    }

    let now = 1_800_000_000_000;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    try {
      const seeded = guardFixture(env);
      using _seededDb = seeded.db;
      const admitted = productionProject(seeded);
      await provisionV3(admitted, seeded);
      const token = await mintOwnerToken(seeded, "keep-me");
      const expiredCookie = await signIn(admitted);
      const liveUnadmitted = projectWithSelector(seeded, selector);
      for (const run of [
        () => postLogout(liveUnadmitted, FORGED_SESSION),
        () => revokePortal(liveUnadmitted, token.id, FORGED_SESSION),
        () => revokeAllPortal(liveUnadmitted, FORGED_SESSION),
      ]) {
        const observed = seeded.observeEffects();
        const reply = await run();
        expect(reply.status).toBe(403);
        expect(JSON.parse(reply.text)).toMatchObject({
          ok: false,
          error: { code: "AUTH_FORBIDDEN" },
        });
        expect(observed()).toEqual(noWrites);
      }
      now += 28_800_001;

      const unadmitted = projectWithSelector(seeded, selector);
      for (const cookie of [FORGED_SESSION, expiredCookie]) {
        for (const run of [
          () => postLogout(unadmitted, cookie),
          () => revokePortal(unadmitted, token.id, cookie),
          () => revokeAllPortal(unadmitted, cookie),
        ]) {
          const observed = seeded.observeEffects();
          const reply = await run();
          expect(reply.status).toBe(403);
          expect(JSON.parse(reply.text)).toMatchObject({
            ok: false,
            error: { code: "AUTH_FORBIDDEN" },
          });
          expect(observed()).toEqual(noWrites);
        }
      }
    } finally {
      clock.mockRestore();
    }
  }
});

test("unadmitted bootstrap refuses recovery revoke when membership cannot be confirmed", async () => {
  const memberBrowser: DeviceBrowserOptions = {
    upstream: {
      begin: (state) =>
        Promise.resolve(`https://clerk.example/oauth/authorize?s=${state}`),
      verify: async (request, now) => {
        const proof = new URL(request.url).searchParams.get("proof") ?? "";
        const claims: IdentityClaims = {
          issuer: env.CLERK_ISSUER,
          subject: "user_Member1",
          audience: env.CLERK_CLIENT_ID,
          expiresAt: now + 3_600_000,
          authenticatedAt: now - 1_000,
        };
        const result = await testIdentityVerifier(
          new Map(proof === "owner" ? [[proof, claims]] : []),
        ).verify(proof, env.CLERK_CLIENT_ID, now);
        return {
          ...result,
          ...(result.ok ? { verifiedAudience: result.identity.audience } : {}),
        };
      },
    },
    redemption: { claimOnce: () => Promise.resolve(true) },
    directory,
  };
  const f = guardFixture(env);
  using _db = f.db;
  const admitted = projectWithSelector(f, "a", memberBrowser);
  await provisionV3(admitted, f);
  const memberApprover = await approverOf({
    issuer: env.CLERK_ISSUER,
    subject: "user_Member1",
  });
  const minted = await issueV3Token(
    writableStore(f.storage),
    f.seal(),
    {
      device: "member-laptop",
      session: "member-run",
      agent: null,
      harness: null,
      ttlMs: 60_000,
    },
    Date.now(),
    memberApprover,
  );
  const cookie = await signIn(admitted);

  const unadmitted = projectWithSelector(f, "beta", memberBrowser);
  const revoked = await revokePortal(unadmitted, String(minted.id), cookie);
  expect(revoked.status).toBe(403);
  expect(revoked.text).toContain("No access");
  const revokedAll = await revokeAllPortal(unadmitted, cookie);
  expect(revokedAll.status).toBe(403);
  expect(revokedAll.text).toContain("No access");
  const row = f.db
    .query<{ revoked_at: number | null }, [string]>(
      "SELECT revoked_at FROM cloud_v3_tokens WHERE id=?",
    )
    .get(String(minted.id));
  expect(row?.revoked_at).toBeNull();
});

const snapshotTables = (db: Fixture["db"]) =>
  db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name",
    )
    .all()
    .map(({ name }) => ({
      name,
      rows: db.query(`SELECT * FROM "${name.replaceAll('"', '""')}"`).values(),
    }));

const setupEncryptedProject = async () => {
  const f = guardFixture({ ...env, CLOUD_KEK_CURRENT: newKey() });
  const admitted = productionProject(f);
  await provisionV3(admitted, f);
  const minted = await mintOwnerToken(f, "encrypted-laptop");
  const created = await admitted.fetch(
    f.request(
      "command",
      {
        op: "issue.create",
        requestId: "encrypted-seed",
        input: { title: "Encrypted row" },
        context: { actor: { kind: "agent", id: "fixture" } },
      },
      { authorization: `Bearer ${minted.token}` },
    ),
  );
  expect(created.status).toBe(200);
  expect(
    f.db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM cloud_v3_dek")
      .get()?.n,
  ).toBe(1);
  expect(
    f.db
      .query<{ kind: string }, []>(
        "SELECT DISTINCT typeof(body) AS kind FROM cloud_v3_pages",
      )
      .all(),
  ).toEqual([{ kind: "blob" }]);
  expect(
    f.db
      .query<{ kind: string }, []>(
        "SELECT DISTINCT typeof(body) AS kind FROM cloud_v3_commits",
      )
      .all(),
  ).toEqual([{ kind: "blob" }]);
  const cookie = await signIn(admitted);
  return { f, minted, cookie };
};

test("unadmitted encrypted bootstrap allows logout and keeps the old cookie refused after the list is fixed", async () => {
  const { f, cookie } = await setupEncryptedProject();
  using _db = f.db;

  const unadmitted = projectWithSelector(f, "beta");
  const out = await postLogout(unadmitted, cookie);
  expect(out.status).toBe(303);
  expect(out.headers.get("location")).toBe("/");
  expect(out.headers.get("set-cookie")).toContain("__Host-forge_session=;");
  expect(out.headers.get("set-cookie")).toContain("Max-Age=0");

  const restored = projectWithSelector(f, "a");
  const after = await getPage(restored, "/portal", cookie);
  expect([after.status, after.headers.get("location")]).toEqual([
    303,
    "/login",
  ]);
});

test("unadmitted encrypted bootstrap refuses portal revoke and revoke-all with no row changes, then revokes once fixed", async () => {
  const { f, minted, cookie } = await setupEncryptedProject();
  using _db = f.db;

  const unadmitted = projectWithSelector(f, "beta");

  const beforeRevoke = snapshotTables(f.db);
  const observedRevoke = f.observeEffects();
  const refused = await revokePortal(unadmitted, minted.id, cookie);
  expect(refused.status).toBe(503);
  expect(outcome(refused.text)).toBe("project_unavailable");
  expect(observedRevoke()).toEqual(noWrites);
  expect(snapshotTables(f.db)).toEqual(beforeRevoke);
  expect(
    f.db
      .query<{ revoked_at: number | null }, [string]>(
        "SELECT revoked_at FROM cloud_v3_tokens WHERE id=?",
      )
      .get(minted.id)?.revoked_at,
  ).toBeNull();

  const beforeRevokeAll = snapshotTables(f.db);
  const observedRevokeAll = f.observeEffects();
  const refusedAll = await revokeAllPortal(unadmitted, cookie);
  expect(refusedAll.status).toBe(503);
  expect(refusedAll.text).toContain(
    "<title>Not every device was revoked · Forge</title>",
  );
  expect(refusedAll.text).toContain(
    '<h1 class="h-lg">Not every device was revoked</h1>',
  );
  expect(refusedAll.text).toContain("try again");
  expect(refusedAll.text).not.toContain("Devices revoked");
  expect(refusedAll.text).toContain("<code>a</code> failed (0)");
  expect(refusedAll.text).not.toContain("<code>a</code> revoked");
  expect(observedRevokeAll()).toEqual(noWrites);
  expect(snapshotTables(f.db)).toEqual(beforeRevokeAll);

  const restored = projectWithSelector(f, "a");
  expect((await getPage(restored, "/portal", cookie)).status).toBe(200);
  const revoked = await revokePortal(restored, minted.id, cookie);
  expect([revoked.status, revoked.headers.get("location")]).toEqual([
    303,
    "/portal",
  ]);
  expect(
    typeof f.db
      .query<{ revoked_at: number | null }, [string]>(
        "SELECT revoked_at FROM cloud_v3_tokens WHERE id=?",
      )
      .get(minted.id)?.revoked_at,
  ).toBe("number");
  const command = await restored.fetch(
    f.request(
      "command",
      {
        op: "issue.create",
        requestId: "after-encrypted-revoke",
        input: { title: "Should refuse" },
        context: { actor: { kind: "agent", id: "fixture" } },
      },
      { authorization: `Bearer ${minted.token}` },
    ),
  );
  expect(command.status).toBe(401);
  expect(await command.json()).toMatchObject({
    ok: false,
    error: { code: "AUTH_REVOKED" },
  });
});
