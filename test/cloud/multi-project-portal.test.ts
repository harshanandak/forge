import { timingSafeEqual } from "node:crypto";
import { expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  importLoginKey,
  mintAssertion,
  PORTAL_HEADER,
} from "../../cloud/src/auth/project-login.ts";
import { Project } from "../../cloud/src/project.ts";
import type { DurableState } from "../../cloud/src/store.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { approverOf } from "../../cloud/src/tokens.ts";
import { sealOf } from "../../cloud/src/v3-seal.ts";
import { issueV3Token } from "../../cloud/src/v3-tokens.ts";
import { createWorker } from "../../cloud/src/worker.ts";
import type { DeviceBrowserOptions } from "../../cloud/src/auth/device-browser.ts";
import type { IdentityClaims } from "../../src/ports/identity.ts";
import { testIdentityVerifier } from "../contract/lib/identity-verifier.ts";
import { browserStorage } from "./browser-storage.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

setDefaultTimeout(30_000);

const ORIGIN = "https://fixture.example";
const ISSUER = "https://clerk.example";
const OWNER = "user_Owner1";
const vars: Record<string, string> = {
  FORGE_CLOUD_PROJECT: "alpha",
  FORGE_V3_PROJECTS: "alpha,beta",
  DEVICE_LOGIN_HMAC_KEY: Buffer.alloc(32, 7).toString("base64url"),
  V3_SEAL_KEY: Buffer.alloc(32, 9).toString("base64url"),
  CLERK_ISSUER: ISSUER,
  FORGE_OWNER_SUBJECT: OWNER,
  CLERK_CLIENT_ID: "client",
  CLERK_REDIRECT_URI: `${ORIGIN}/callback`,
  FORGE_CLOUD_ID_PREFIX: "forge",
  ADMIN_TOKEN: "admin-secret",
};

function fixture() {
  const ownerClaims = (now: number): IdentityClaims => ({
    issuer: ISSUER,
    subject: OWNER,
    audience: "client",
    expiresAt: now + 3_600_000,
    authenticatedAt: now - 1_000,
  });
  const browser: DeviceBrowserOptions = {
    upstream: {
      begin: (state: string) =>
        Promise.resolve(`https://clerk.example/authorize?s=${state}`),
      verify: async (request: Request, now: number) => {
        const proof = new URL(request.url).searchParams.get("proof") ?? "";
        const known: [string, IdentityClaims][] =
          proof === "owner" ? [[proof, ownerClaims(now)]] : [];
        const result = await testIdentityVerifier(new Map(known)).verify(
          proof,
          "client",
          now,
        );
        return {
          ...result,
          ...(result.ok ? { verifiedAudience: result.identity.audience } : {}),
        };
      },
    },
    redemption: { claimOnce: () => Promise.resolve(true) },
  };
  const databases: Record<string, Database> = {};
  const storages: Record<string, DurableState["storage"]> = {};
  const projects: Record<string, Project> = {};
  const faults = { dark: new Set<string>() };
  const bindings = {
    ...vars,
    PROJECTS: {
      idFromName: (name: string) => name,
      get: (id: unknown) => {
        const found = projects[String(id)];
        if (found === undefined)
          return {
            fetch: () => Promise.resolve(new Response("{}", { status: 404 })),
          };
        return {
          fetch: (request: Request) => {
            const route = new URL(request.url).pathname.split("/")[3];
            if (
              (route === "portallist" || route === "portalrevoke") &&
              faults.dark.has(String(id))
            )
              return Promise.reject(new Error("injected failure"));
            return found.fetch(request);
          },
        };
      },
    },
  };
  const makeProject = (name: string): Project => {
    const db = new Database(":memory:");
    databases[name] = db;
    const { storage } = browserStorage(db);
    storages[name] = storage;
    const context = {
      storage,
      id: { toString: () => name },
      sockets: { accept: () => {}, open: () => [], autoResponse: () => {} },
      socketPair: () => {
        throw new Error("no socket pair in this fixture");
      },
      socketResponse: () => new Response(null, { status: 101 }),
    } as unknown as DurableState;
    const project = new Project(context, bindings, browser);
    projects[name] = project;
    return project;
  };
  makeProject("alpha");
  makeProject("beta");
  const provision = async (name: string) => {
    const response = await projects[name]!.fetch(
      new Request(`${ORIGIN}/p/${name}/provision`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      }),
    );
    expect(response.status).toBe(200);
  };
  const mint = async (name: string, device: string, approver: string) => {
    const minted = await issueV3Token(
      writableStore(storages[name]!),
      sealOf(bindings, { toString: () => name }),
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
  const signIn = async () => {
    const started = await projects.alpha!.fetch(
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
    const callback = await projects.alpha!.fetch(
      new Request(
        `${ORIGIN}/callback?${new URLSearchParams({ state, code: "clerk-code", proof: "owner" })}`,
        { headers: { cookie: bind } },
      ),
    );
    expect(callback.status).toBe(303);
    return callback.headers.get("set-cookie")!.split(";")[0]!;
  };
  const portal = async (cookie: string) => {
    const response = await projects.alpha!.fetch(
      new Request(`${ORIGIN}/portal`, { headers: { cookie } }),
    );
    return { status: response.status, text: await response.text() };
  };
  const postForm = async (
    path: string,
    cookie: string,
    form: Record<string, string>,
  ) => {
    const response = await projects.alpha!.fetch(
      new Request(`${ORIGIN}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: ORIGIN,
          cookie,
        },
        body: new URLSearchParams(form).toString(),
      }),
    );
    return {
      status: response.status,
      text: await response.text(),
      location: response.headers.get("location"),
    };
  };
  const revokedAt = (name: string, id: string) =>
    databases[name]!.query<{ revoked_at: number | null }, [string]>(
      "SELECT revoked_at FROM cloud_v3_tokens WHERE id=?",
    ).get(id)?.revoked_at;
  const ownerApprover = () => approverOf({ issuer: ISSUER, subject: OWNER });
  return {
    projects,
    bindings,
    faults,
    provision,
    mint,
    signIn,
    portal,
    revokeIn: (cookie: string, project: string, id: string) =>
      postForm("/portal/revoke", cookie, { id, project, confirm: "yes" }),
    revokeAll: (cookie: string) =>
      postForm("/portal/revoke-all", cookie, { confirm: "yes" }),
    revokedAt,
    ownerApprover,
  };
}

test("the portal lists the signed-in owner's devices in every admitted project", async () => {
  const f = fixture();
  await f.provision("alpha");
  await f.provision("beta");
  const approver = await f.ownerApprover();
  const alphaDevice = await f.mint("alpha", "alpha-laptop", approver);
  const betaDevice = await f.mint("beta", "beta-laptop", approver);
  const cookie = await f.signIn();
  const page = await f.portal(cookie);
  expect(page.status).toBe(200);
  expect(page.text).toContain("<h2>alpha</h2>");
  expect(page.text).toContain("<h2>beta</h2>");
  expect(page.text).toContain("alpha-laptop");
  expect(page.text).toContain(alphaDevice.id);
  expect(page.text).toContain("beta-laptop");
  expect(page.text).toContain(betaDevice.id);
  expect(page.text).toContain('name="project" value="beta"');
});

test("a per-project revoke kills only that project's device", async () => {
  const f = fixture();
  await f.provision("alpha");
  await f.provision("beta");
  const approver = await f.ownerApprover();
  const alphaDevice = await f.mint("alpha", "alpha-laptop", approver);
  const betaDevice = await f.mint("beta", "beta-laptop", approver);
  const cookie = await f.signIn();
  const revoked = await f.revokeIn(cookie, "beta", betaDevice.id);
  expect(revoked.status).toBe(303);
  expect(revoked.location).toBe("/portal");
  expect(typeof f.revokedAt("beta", betaDevice.id)).toBe("number");
  expect(f.revokedAt("alpha", alphaDevice.id)).toBeNull();
  const page = await f.portal(cookie);
  expect(page.text).not.toContain(betaDevice.id);
  expect(page.text).toContain(alphaDevice.id);
});

test("a global revoke kills the owner's devices in every project and reports each project", async () => {
  const f = fixture();
  await f.provision("alpha");
  await f.provision("beta");
  const approver = await f.ownerApprover();
  const alphaDevice = await f.mint("alpha", "alpha-laptop", approver);
  const betaOne = await f.mint("beta", "beta-laptop", approver);
  const betaTwo = await f.mint("beta", "beta-phone", approver);
  const cookie = await f.signIn();
  const result = await f.revokeAll(cookie);
  expect(result.status).toBe(200);
  expect(result.text).toContain("<code>alpha</code> revoked (1)");
  expect(result.text).toContain("<code>beta</code> revoked (2)");
  expect(typeof f.revokedAt("alpha", alphaDevice.id)).toBe("number");
  expect(typeof f.revokedAt("beta", betaOne.id)).toBe("number");
  expect(typeof f.revokedAt("beta", betaTwo.id)).toBe("number");
  const page = await f.portal(cookie);
  expect(page.text).not.toContain(alphaDevice.id);
  expect(page.text).not.toContain(betaOne.id);
});

test("another user's device id is refused in every project and by a global revoke", async () => {
  const f = fixture();
  await f.provision("alpha");
  await f.provision("beta");
  const foreign = await approverOf({ issuer: ISSUER, subject: "user_Other2" });
  const alphaForeign = await f.mint("alpha", "foreign-laptop", foreign);
  const betaForeign = await f.mint("beta", "foreign-phone", foreign);
  const cookie = await f.signIn();
  const page = await f.portal(cookie);
  expect(page.text).not.toContain(alphaForeign.id);
  expect(page.text).not.toContain(betaForeign.id);
  for (const [name, device] of [
    ["alpha", alphaForeign],
    ["beta", betaForeign],
  ] as const) {
    const refused = await f.revokeIn(cookie, name, device.id);
    expect(refused.status).toBe(400);
    expect(refused.text).toContain("Device not revoked");
    expect(f.revokedAt(name, device.id)).toBeNull();
  }
  const global = await f.revokeAll(cookie);
  expect(global.status).toBe(200);
  expect(global.text).toContain("<code>alpha</code> revoked (0)");
  expect(global.text).toContain("<code>beta</code> revoked (0)");
  expect(f.revokedAt("alpha", alphaForeign.id)).toBeNull();
  expect(f.revokedAt("beta", betaForeign.id)).toBeNull();
});

test("a down project is shown stale while the others stay listed and revocable", async () => {
  const f = fixture();
  await f.provision("alpha");
  await f.provision("beta");
  const approver = await f.ownerApprover();
  const alphaDevice = await f.mint("alpha", "alpha-laptop", approver);
  const betaDevice = await f.mint("beta", "beta-laptop", approver);
  const cookie = await f.signIn();
  f.faults.dark.add("beta");
  const page = await f.portal(cookie);
  expect(page.status).toBe(200);
  expect(page.text).toContain("<h2>alpha</h2>");
  expect(page.text).toContain(alphaDevice.id);
  expect(page.text).toContain("<h2>beta — stale</h2>");
  expect(page.text).not.toContain(betaDevice.id);
  const refused = await f.revokeIn(cookie, "beta", betaDevice.id);
  expect(refused.status).toBe(503);
  expect(refused.text).toContain("project_unavailable");
  expect(f.revokedAt("beta", betaDevice.id)).toBeNull();
  const revoked = await f.revokeIn(cookie, "alpha", alphaDevice.id);
  expect(revoked.status).toBe(303);
  expect(typeof f.revokedAt("alpha", alphaDevice.id)).toBe("number");
  const global = await f.revokeAll(cookie);
  expect(global.text).toContain("<code>alpha</code> revoked (0)");
  expect(global.text).toContain("<code>beta</code> stale (0)");
  expect(f.revokedAt("beta", betaDevice.id)).toBeNull();
});

test("a portal header forged at the edge is stripped and a direct assertion is single-use", async () => {
  const f = fixture();
  await f.provision("alpha");
  await f.provision("beta");
  const approver = await f.ownerApprover();
  const betaDevice = await f.mint("beta", "beta-laptop", approver);
  const key = await importLoginKey(vars.DEVICE_LOGIN_HMAC_KEY!);
  const assertion = await mintAssertion(
    key,
    ["portal-revoke", "beta", betaDevice.id, approver],
    Date.now() + 10_000,
  );
  const body = JSON.stringify({ id: betaDevice.id, approver });
  const worker = createWorker();
  const forged = await worker.fetch(
    new Request(`${ORIGIN}/p/beta/portalrevoke`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        authorization: `Bearer ${betaDevice.token}`,
        [PORTAL_HEADER]: assertion,
      },
      body,
    }),
    f.bindings as never,
  );
  expect(forged.status).toBe(403);
  expect(f.revokedAt("beta", betaDevice.id)).toBeNull();
  const direct = () =>
    f.projects.beta!.fetch(
      new Request("https://project.internal/p/beta/portalrevoke", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [PORTAL_HEADER]: assertion,
        },
        body,
      }),
    );
  expect((await direct()).status).toBe(200);
  expect(typeof f.revokedAt("beta", betaDevice.id)).toBe("number");
  expect((await direct()).status).toBe(403);
});
