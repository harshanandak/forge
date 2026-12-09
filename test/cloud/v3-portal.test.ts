import { timingSafeEqual } from "node:crypto";
import { expect, setDefaultTimeout, test } from "bun:test";
import type { DeviceBrowserOptions } from "../../cloud/src/auth/device-browser.ts";
import type { DirectoryPort } from "../../cloud/src/auth/directory.ts";
import { Project } from "../../cloud/src/project.ts";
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
const browser: DeviceBrowserOptions = {
  upstream: {
    begin: (state) =>
      Promise.resolve(`https://clerk.example/oauth/authorize?s=${state}`),
    verify: () => Promise.resolve({ ok: false, reason: "invalid_proof" }),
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

const getPage = (project: Project, path: string) =>
  project.fetch(new Request(`${ORIGIN}${path}`)).then(replyOf);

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
