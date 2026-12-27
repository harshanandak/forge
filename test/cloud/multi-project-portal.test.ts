import { timingSafeEqual } from "node:crypto";
import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  importLoginKey,
  LOGIN,
  mintAssertion,
  PORTAL_HEADER,
} from "../../cloud/src/auth/project-login.ts";
import { Directory } from "../../cloud/src/adapters/workers-oauth/directory.ts";
import {
  DIRECTORY_SCHEMA,
  addOrgMember,
  bindOrgProject,
  createOrg,
  durableDirectory,
  MEMBERS,
  revokeMember,
  revokeOrgMember,
} from "../../cloud/src/auth/directory.ts";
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

function fixture(
  extra: Record<string, string> = {},
  directory?: DeviceBrowserOptions["directory"],
) {
  const ownerClaims = (now: number): IdentityClaims => ({
    issuer: ISSUER,
    subject: OWNER,
    audience: "client",
    expiresAt: now + 3_600_000,
    authenticatedAt: now - 1_000,
  });
  const browser: DeviceBrowserOptions = {
    ...(directory ? { directory } : {}),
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
  const contexts: Record<string, DurableState> = {};
  const projects: Record<string, Project> = {};
  const faults = { dark: new Set<string>() };
  const resolved: string[] = [];
  const fetched: string[] = [];
  const bindings = {
    ...vars,
    ...extra,
    PROJECTS: {
      idFromName: (name: string) => {
        resolved.push(name);
        return name;
      },
      get: (id: unknown) => {
        fetched.push(String(id));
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
    contexts[name] = context;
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
  const spent = (name: string) =>
    Object.keys(
      (
        JSON.parse(
          databases[name]!.query<{ state: string }, []>(
            `SELECT state FROM ${LOGIN}`,
          ).get()!.state,
        ) as { mints: Record<string, unknown> }
      ).mints,
    );
  const ownerApprover = () => approverOf({ issuer: ISSUER, subject: OWNER });
  const reconfigure = (selector: string) => {
    const updated = { ...bindings, FORGE_V3_PROJECTS: selector };
    for (const name of Object.keys(projects))
      projects[name] = new Project(contexts[name]!, updated, browser);
  };
  return {
    projects,
    bindings,
    faults,
    resolved,
    fetched,
    reconfigure,
    provision,
    mint,
    signIn,
    portal,
    revokeIn: (cookie: string, project: string, id: string) =>
      postForm("/portal/revoke", cookie, { id, project, confirm: "yes" }),
    revokeAll: (cookie: string) =>
      postForm("/portal/revoke-all", cookie, { confirm: "yes" }),
    revokedAt,
    spent,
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
    f.bindings,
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

test("with a fixed clock two portal listings and two global revokes reach the other project", async () => {
  const f = fixture();
  await f.provision("alpha");
  await f.provision("beta");
  const device = await f.mint("beta", "beta-laptop", await f.ownerApprover());
  const cookie = await f.signIn();
  const clock = spyOn(Date, "now").mockReturnValue(Date.now());
  try {
    for (const page of [await f.portal(cookie), await f.portal(cookie)])
      expect(page.text).toContain(device.id);
    expect((await f.revokeAll(cookie)).text).toContain(
      "<code>beta</code> revoked (1)",
    );
    expect((await f.revokeAll(cookie)).text).toContain(
      "<code>beta</code> revoked (0)",
    );
  } finally {
    clock.mockRestore();
  }
});

test("a listing assertion is refused when replayed, re-salted or in the older unsalted form, and spent ones leave the ledger", async () => {
  const f = fixture();
  await f.provision("beta");
  const approver = await f.ownerApprover();
  const key = await importLoginKey(vars.DEVICE_LOGIN_HMAC_KEY!);
  const parts = ["portal-list", "beta", approver];
  const signed = () => mintAssertion(key, parts, Date.now() + 10_000);
  const list = async (assertion: string) =>
    (
      await f.projects.beta!.fetch(
        new Request("https://project.internal/p/beta/portallist", {
          method: "POST",
          headers: { [PORTAL_HEADER]: assertion },
          body: JSON.stringify({ approver }),
        }),
      )
    ).status;
  const start = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    const captured = await signed();
    const [expiry, salt, tag] = captured.split(".");
    const resalted = [expiry, salt!.replace(/./g, "0"), tag].join(".");
    expect(await list(resalted)).toBe(403);
    expect(await list(`${expiry}.${tag}`)).toBe(403);
    expect(await list(captured)).toBe(200);
    expect(await list(captured)).toBe(403);
    expect(await list(await signed())).toBe(200);
    expect(f.spent("beta")).toHaveLength(2);
    clock.mockReturnValue(start + 600_000);
    const later = await signed();
    expect(await list(later)).toBe(200);
    expect(f.spent("beta")).toEqual([later.split(".")[2]!]);
  } finally {
    clock.mockRestore();
  }
});

test("recovery revoke reaches bootstrap and admitted projects and never calls an unadmitted third project", async () => {
  const f = fixture();
  await f.provision("alpha");
  await f.provision("beta");
  const approver = await f.ownerApprover();
  const alphaOne = await f.mint("alpha", "alpha-one", approver);
  const alphaTwo = await f.mint("alpha", "alpha-two", approver);
  const betaOne = await f.mint("beta", "beta-one", approver);
  const betaTwo = await f.mint("beta", "beta-two", approver);
  const cookie = await f.signIn();

  f.reconfigure("beta");
  f.resolved.length = 0;
  f.fetched.length = 0;

  const refused = await f.revokeIn(cookie, "gamma", alphaOne.id);
  expect(refused.status).toBe(400);
  expect(refused.text).toContain("Device not revoked");
  expect(f.resolved).not.toContain("gamma");
  expect(f.fetched).not.toContain("gamma");

  const revokedBeta = await f.revokeIn(cookie, "beta", betaOne.id);
  expect([revokedBeta.status, revokedBeta.location]).toEqual([303, "/portal"]);
  expect(typeof f.revokedAt("beta", betaOne.id)).toBe("number");
  expect(f.revokedAt("alpha", alphaOne.id)).toBeNull();

  const revokedAlpha = await f.revokeIn(cookie, "alpha", alphaOne.id);
  expect([revokedAlpha.status, revokedAlpha.location]).toEqual([
    303,
    "/portal",
  ]);
  expect(typeof f.revokedAt("alpha", alphaOne.id)).toBe("number");

  const revokedAll = await f.revokeAll(cookie);
  expect(revokedAll.status).toBe(200);
  expect(revokedAll.text).toContain("<code>alpha</code> revoked (1)");
  expect(revokedAll.text).toContain("<code>beta</code> revoked (1)");
  expect(typeof f.revokedAt("alpha", alphaTwo.id)).toBe("number");
  expect(typeof f.revokedAt("beta", betaTwo.id)).toBe("number");
  expect(f.resolved).not.toContain("gamma");
  expect(f.fetched).not.toContain("gamma");
});

test("recovery revoke under a malformed selector revokes only bootstrap and never calls another project", async () => {
  const f = fixture();
  await f.provision("alpha");
  await f.provision("beta");
  const approver = await f.ownerApprover();
  const alphaDevice = await f.mint("alpha", "alpha-laptop", approver);
  const betaDevice = await f.mint("beta", "beta-laptop", approver);
  const cookie = await f.signIn();

  f.reconfigure("alpha,alpha");
  f.resolved.length = 0;
  f.fetched.length = 0;

  for (const target of ["beta", "gamma"] as const) {
    const refused = await f.revokeIn(cookie, target, betaDevice.id);
    expect(refused.status).toBe(400);
    expect(refused.text).toContain("Device not revoked");
  }
  expect(f.resolved).not.toContain("beta");
  expect(f.resolved).not.toContain("gamma");
  expect(f.fetched).not.toContain("beta");
  expect(f.fetched).not.toContain("gamma");

  const revokedAll = await f.revokeAll(cookie);
  expect(revokedAll.status).toBe(200);
  expect(revokedAll.text).toContain("<code>alpha</code> revoked (1)");
  expect(revokedAll.text).not.toContain("<code>beta</code>");
  expect(typeof f.revokedAt("alpha", alphaDevice.id)).toBe("number");
  expect(f.revokedAt("beta", betaDevice.id)).toBeNull();
  expect(f.resolved).not.toContain("beta");
  expect(f.fetched).not.toContain("beta");
});

test("revoke-all page reflects all revoked, partly failed and all failed outcomes", async () => {
  const f = fixture({
    CLOUD_KEK_CURRENT: Buffer.alloc(32, 11).toString("base64url"),
  });
  await f.provision("alpha");
  await f.provision("beta");
  const approver = await f.ownerApprover();
  await f.mint("alpha", "alpha-one", approver);
  const cookie = await f.signIn();

  const allOk = await f.revokeAll(cookie);
  expect(allOk.status).toBe(200);
  expect(allOk.text).toContain("<title>Devices revoked · Forge</title>");
  expect(allOk.text).toContain("Your Forge Cloud devices were revoked.");
  expect(allOk.text).toContain('<h1 class="h-lg">Devices revoked</h1>');
  expect(allOk.text).not.toContain("try again");
  expect(allOk.text).toContain("<code>alpha</code> revoked (1)");
  expect(allOk.text).toContain("<code>beta</code> revoked (0)");

  f.faults.dark.add("beta");
  const partial = await f.revokeAll(cookie);
  expect(partial.status).toBe(200);
  expect(partial.text).toContain(
    "<title>Not every device was revoked · Forge</title>",
  );
  expect(partial.text).toContain("Not every Forge Cloud device was revoked.");
  expect(partial.text).toContain(
    '<h1 class="h-lg">Not every device was revoked</h1>',
  );
  expect(partial.text).toContain("try again");
  expect(partial.text).not.toContain("Devices revoked");
  expect(partial.text).toContain("<code>alpha</code> revoked (0)");
  expect(partial.text).toContain("<code>beta</code> stale (0)");

  const alphaTwo = await f.mint("alpha", "alpha-two", approver);
  f.reconfigure("beta");
  const allFailed = await f.revokeAll(cookie);
  expect(allFailed.status).toBe(503);
  expect(allFailed.text).toContain(
    "<title>Not every device was revoked · Forge</title>",
  );
  expect(allFailed.text).toContain("Not every Forge Cloud device was revoked.");
  expect(allFailed.text).toContain(
    '<h1 class="h-lg">Not every device was revoked</h1>',
  );
  expect(allFailed.text).toContain("try again");
  expect(allFailed.text).not.toContain("Devices revoked");
  expect(allFailed.text).toContain("<code>alpha</code> failed (0)");
  expect(allFailed.text).toContain("<code>beta</code> stale (0)");
  expect(f.revokedAt("alpha", alphaTwo.id)).toBeNull();
});

test("a portal member sees only their own organization's projects", async () => {
  const raw = new Database(":memory:");
  try {
    const { storage } = browserStorage(raw);
    const db = writableStore(storage);
    storage.transactionSync(() => {
      for (const statement of DIRECTORY_SCHEMA) db.run(statement);
    });
    const object = new Directory({ storage });
    const directory = durableDirectory({
      idFromName: (name) => name,
      get: () => object,
    });
    const now = Date.now();
    for (const [project, subject] of [
      ["alpha", OWNER],
      ["beta", "user_Other"],
    ] as const) {
      const org = createOrg(db, project, now);
      await addOrgMember(
        db,
        org.orgId,
        { issuer: ISSUER, subject },
        "member",
        now,
      );
      bindOrgProject(db, org.orgId, project, now);
    }
    const f = fixture({ FORGE_OWNER_SUBJECT: "user_Configured" }, directory);
    await f.provision("alpha");
    await f.provision("beta");
    const cookie = await f.signIn();
    const page = await f.portal(cookie);
    expect(page.status).toBe(200);
    expect(page.text).toContain("<h2>alpha</h2>");
    expect(page.text).not.toContain("beta");
    expect((await f.revokeAll(cookie)).text).not.toContain("beta");
    expect(f.fetched).not.toContain("beta");
  } finally {
    raw.close();
  }
}, 30_000);

const REFUSED_PATHS = [
  ["/portal", undefined],
  ["/portal/revoke", { id: "0123456789abcdef", confirm: "yes" }],
  [
    "/portal/revoke",
    { id: "0123456789abcdef", project: "beta", confirm: "yes" },
  ],
  ["/portal/revoke-all", { confirm: "yes" }],
] as const;

async function memberFixture(
  joined: readonly string[],
  extra: Record<string, string> = {},
) {
  const raw = new Database(":memory:");
  const { storage } = browserStorage(raw);
  const db = writableStore(storage);
  storage.transactionSync(() => {
    for (const statement of DIRECTORY_SCHEMA) db.run(statement);
  });
  const object = new Directory({ storage });
  const lookups: string[] = [];
  const outage = { reply: undefined as (() => Promise<Response>) | undefined };
  const directory = durableDirectory({
    idFromName: (name) => name,
    get: () => ({
      fetch: (request) => {
        lookups.push(new URL(request.url).pathname);
        return outage.reply?.() ?? object.fetch(request);
      },
    }),
  });
  const approver = await approverOf({ issuer: ISSUER, subject: OWNER });
  const join = (project: string) =>
    db.run(
      `INSERT INTO ${MEMBERS} (project, issuer, subject, approver, role, invite_hash, added_at, revoked_at) VALUES (?, ?, ?, ?, 'member', 'seed', ?, NULL)`,
      [project, ISSUER, OWNER, approver, Date.now()],
    );
  for (const project of joined) join(project);
  const f = fixture(
    { FORGE_OWNER_SUBJECT: "user_Configured", ...extra },
    directory,
  );
  await f.provision("alpha");
  await f.provision("beta");
  const cookie = await f.signIn();
  const visit = async (
    path: string,
    form: Record<string, string> | undefined,
    jar = cookie,
  ) => {
    const response = await f.projects.alpha!.fetch(
      new Request(`${ORIGIN}${path}`, {
        method: form === undefined ? "GET" : "POST",
        headers: { origin: ORIGIN, cookie: jar },
        ...(form === undefined
          ? {}
          : { body: new URLSearchParams(form).toString() }),
      }),
    );
    return {
      status: response.status,
      location: response.headers.get("location"),
      text: await response.text(),
    };
  };
  const expectRefusedEverywhere = async () => {
    f.fetched.length = 0;
    for (const [path, form] of REFUSED_PATHS) {
      const reply = await visit(path, form);
      expect([path, reply.status]).toEqual([path, 403]);
      expect(reply.text).toContain('<h1 class="h-lg">No access</h1>');
      expect(reply.text).not.toContain("alpha");
      expect(reply.text).not.toContain("beta");
    }
    expect(f.fetched).toEqual([]);
  };
  return {
    ...f,
    db,
    approver,
    lookups,
    outage,
    cookie,
    visit,
    portal: (jar: string) => visit("/portal", undefined, jar),
    revokeIn: (jar: string, project: string, id: string) =>
      visit("/portal/revoke", { id, project, confirm: "yes" }, jar),
    revokeAll: (jar: string) =>
      visit("/portal/revoke-all", { confirm: "yes" }, jar),
    expectRefusedEverywhere,
    close: () => {
      raw.close();
    },
  };
}

test("a member of only a non-default project sees and revokes devices there and nothing of the default project", async () => {
  const f = await memberFixture(["beta"]);
  try {
    const hidden = await f.mint("alpha", "hidden-laptop", f.approver);
    const one = await f.mint("beta", "beta-laptop", f.approver);
    const two = await f.mint("beta", "beta-phone", f.approver);
    const page = await f.portal(f.cookie);
    expect(page.status).toBe(200);
    expect(page.text).toContain("<h2>beta</h2>");
    expect(page.text).toContain(one.id);
    for (const secret of ["alpha", "hidden-laptop", hidden.id])
      expect(page.text).not.toContain(secret);
    const revoked = await f.revokeIn(f.cookie, "beta", one.id);
    expect([revoked.status, revoked.location]).toEqual([303, "/portal"]);
    expect(typeof f.revokedAt("beta", one.id)).toBe("number");
    const all = await f.revokeAll(f.cookie);
    expect(all.status).toBe(200);
    expect(all.text).toContain("<code>beta</code> revoked (1)");
    expect(all.text).not.toContain("alpha");
    expect(typeof f.revokedAt("beta", two.id)).toBe("number");
    expect(f.revokedAt("alpha", hidden.id)).toBeNull();
  } finally {
    f.close();
  }
});

test("a person in no project is refused on every portal route and no project is called", async () => {
  const f = await memberFixture([]);
  try {
    const own = await f.mint("beta", "beta-laptop", f.approver);
    await f.expectRefusedEverywhere();
    expect((await f.revokeIn(f.cookie, "beta", own.id)).status).toBe(403);
    expect(f.revokedAt("beta", own.id)).toBeNull();
  } finally {
    f.close();
  }
});

for (const [mine, other] of [
  ["alpha", "beta"],
  ["beta", "alpha"],
] as const)
  test(`a member of ${mine} gets one answer for ${other} and for a project that does not exist`, async () => {
    const f = await memberFixture([mine]);
    try {
      const hidden = await f.mint(other, "hidden-laptop", f.approver);
      f.fetched.length = 0;
      const missing = await f.revokeIn(f.cookie, "gamma", hidden.id);
      expect(missing.status).toBe(400);
      expect(missing.text).toContain("Device not revoked");
      expect(await f.revokeIn(f.cookie, other, hidden.id)).toEqual(missing);
      f.faults.dark.add(other);
      expect(await f.revokeIn(f.cookie, other, hidden.id)).toEqual(missing);
      expect(f.revokedAt(other, hidden.id)).toBeNull();
      expect(f.fetched).toEqual([]);
    } finally {
      f.close();
    }
  });

test("a changed project in the URL, form or cookie gives no access to another project", async () => {
  const f = await memberFixture(["beta"]);
  try {
    const hidden = await f.mint("alpha", "hidden-laptop", f.approver);
    const plain = await f.portal(f.cookie);
    for (const [path, jar] of [
      ["/portal?project=alpha", f.cookie],
      ["/portal", `${f.cookie}; project=alpha; forge_project=alpha`],
    ] as const) {
      const page = await f.visit(path, undefined, jar);
      expect([page.status, page.text]).toEqual([200, plain.text]);
    }
    for (const [path, form] of [
      ["/portal/revoke?project=alpha", { id: hidden.id, confirm: "yes" }],
      [
        "/portal/revoke?project=beta",
        { id: hidden.id, project: "alpha", confirm: "yes" },
      ],
      ["/portal/revoke", { id: hidden.id, project: "ALPHA", confirm: "yes" }],
    ] as const)
      expect((await f.visit(path, form)).status).toBe(400);
    const all = await f.visit("/portal/revoke-all?project=alpha", {
      project: "alpha",
      confirm: "yes",
    });
    expect(all.text).not.toContain("alpha");
    expect(f.revokedAt("alpha", hidden.id)).toBeNull();
    const forged = await f.visit(
      "/portal",
      undefined,
      `${f.cookie.slice(0, -4)}AAAA`,
    );
    expect([forged.status, forged.location]).toEqual([303, "/login"]);
  } finally {
    f.close();
  }
});

test("a removed member is refused on the next request, directly or through an organisation", async () => {
  const f = await memberFixture(["beta"]);
  try {
    expect((await f.portal(f.cookie)).status).toBe(200);
    revokeMember(f.db, "beta", ISSUER, OWNER, Date.now());
    await f.expectRefusedEverywhere();
    const org = createOrg(f.db, "acme", Date.now());
    const identity = { issuer: ISSUER, subject: OWNER };
    await addOrgMember(f.db, org.orgId, identity, "member", Date.now());
    bindOrgProject(f.db, org.orgId, "beta", Date.now());
    await f.expectRefusedEverywhere();
    bindOrgProject(f.db, org.orgId, "alpha", Date.now());
    const page = await f.portal(f.cookie);
    expect(page.status).toBe(200);
    expect(page.text).not.toContain("beta");
    revokeOrgMember(f.db, org.orgId, ISSUER, OWNER, Date.now());
    await f.expectRefusedEverywhere();
  } finally {
    f.close();
  }
});

test("a member removed from one of two projects loses that project on the next request", async () => {
  const f = await memberFixture(["alpha", "beta"]);
  try {
    const own = await f.mint("beta", "beta-laptop", f.approver);
    expect((await f.portal(f.cookie)).text).toContain(own.id);
    revokeMember(f.db, "beta", ISSUER, OWNER, Date.now());
    const page = await f.portal(f.cookie);
    expect(page.status).toBe(200);
    expect(page.text).toContain("<h2>alpha</h2>");
    expect(page.text).not.toContain("beta");
    expect((await f.revokeIn(f.cookie, "beta", own.id)).status).toBe(400);
    expect(f.revokedAt("beta", own.id)).toBeNull();
  } finally {
    f.close();
  }
});

for (const [how, reply] of [
  ["throws", () => Promise.reject(new Error("injected failure"))],
  [
    "answers with an error",
    () =>
      Promise.resolve(
        Response.json(
          { ok: false, error: { code: "UNAVAILABLE" } },
          { status: 503 },
        ),
      ),
  ],
  [
    "answers with a malformed body",
    () => Promise.resolve(new Response("{", { status: 200 })),
  ],
] as const)
  test(`a member is refused while the membership lookup ${how}`, async () => {
    const f = await memberFixture(["alpha", "beta"]);
    try {
      f.outage.reply = reply;
      await f.expectRefusedEverywhere();
      f.outage.reply = undefined;
      expect((await f.portal(f.cookie)).status).toBe(200);
    } finally {
      f.close();
    }
  });

test("every portal request asks the directory once, even with more projects than one batch holds", async () => {
  const names = Array.from({ length: 300 }, (_, at) => `project-${at}`);
  const f = await memberFixture(["alpha", "beta"], {
    FORGE_V3_PROJECTS: ["beta", ...names, "alpha"].join(","),
  });
  try {
    for (const [path, form] of REFUSED_PATHS) {
      f.lookups.length = 0;
      const reply = await f.visit(path, form);
      expect(reply.status).not.toBe(403);
      expect(f.lookups).toEqual(["/member-roles"]);
    }
    const page = await f.portal(f.cookie);
    expect(page.text).toContain("<h2>alpha</h2>");
    expect(page.text).toContain("<h2>beta</h2>");
  } finally {
    f.close();
  }
});
