import { expect, mock, setDefaultTimeout, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Project } from "../../cloud/src/project.ts";
import { Directory } from "../../cloud/src/adapters/workers-oauth/directory.ts";
import {
  ORG_PROJECTS,
  ORGS,
  durableDirectory,
  type MemberRole,
} from "../../cloud/src/auth/directory.ts";
import { parseRoute } from "../../src/serve/router.ts";
import { browserStorage } from "./browser-storage.fixture.ts";

setDefaultTimeout(20_000);
if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: crypto.timingSafeEqual.bind(crypto),
  });
await mock.module("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
const { createConfiguredWorker } =
  await import("../../cloud/src/adapters/workers-oauth/compose.ts");

const ORIGIN = "https://w.example";
const ADMIN_TOKEN = "admin-secret";
const ISSUER = "https://clerk.example";
type Reply = {
  status: number;
  text: string;
  value: Record<string, unknown>;
  code: string | undefined;
};

async function fixture(configured = true) {
  const directoryDb = new Database(":memory:");
  const directoryObject = new Directory(browserStorage(directoryDb));
  const DIRECTORY = {
    idFromName: (name: string) => name,
    get: () => directoryObject,
  };
  const directory = durableDirectory(DIRECTORY);
  const keys = (await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const pkcs8 = await crypto.subtle.exportKey("pkcs8", keys.privateKey);
  const objects = new Map<string, { project: Project; db: Database }>();
  const oauthNamespace = {
    idFromName: (name: string) => name,
    get: () => ({ fetch: () => Promise.resolve(Response.json({})) }),
  };
  const vars: Record<string, unknown> = {
    FORGE_CLOUD_PROJECT: "p",
    FORGE_V3_PROJECTS: "p,q,ghost",
    FORGE_CLOUD_ID_PREFIX: "work",
    V3_SEAL_KEY: Buffer.alloc(32, 9).toString("base64url"),
    DEVICE_LOGIN_HMAC_KEY: Buffer.alloc(32, 7).toString("base64url"),
    CLERK_ISSUER: ISSUER,
    FORGE_OWNER_SUBJECT: "user_BootstrapOwner",
    CLERK_CLIENT_ID: "client",
    CLERK_REDIRECT_URI: `${ORIGIN}/callback`,
    FORGE_API_RESOURCE: ORIGIN,
    FORGE_BINDING_SIGNING_KEY: Buffer.from(pkcs8).toString("base64"),
    FORGE_BINDING_KID: "key",
    OAUTH_TIMEOUT_MS: "5000",
    ADMIN_TOKEN,
    OAUTH_KV: {
      get: () => Promise.resolve(null),
      put: () => Promise.resolve(),
      delete: () => Promise.resolve(),
      list: () =>
        Promise.resolve({ keys: [], list_complete: true, cursor: "" }),
    },
    CODE_REDEMPTION: oauthNamespace,
    GRANT_STATE: oauthNamespace,
    DIRECTORY,
  };
  const objectOf = (name: string) => {
    let held = objects.get(name);
    if (held === undefined) {
      const db = new Database(":memory:");
      const project = new Project(
        { storage: browserStorage(db).storage, id: { toString: () => name } },
        vars,
        configured ? { directory } : {},
      );
      objects.set(name, (held = { project, db }));
    }
    return held;
  };
  vars.PROJECTS = {
    idFromName: (name: string) => name,
    get: (name: string) => objectOf(name).project,
  };
  const worker = createConfiguredWorker();
  const send = async (
    path: string,
    json?: unknown,
    token: string | undefined = ADMIN_TOKEN,
  ): Promise<Reply> => {
    const response = await worker.fetch(
      new Request(`${ORIGIN}/p/${path}`, {
        method: json === undefined ? "GET" : "POST",
        headers: {
          "CF-Connecting-IP": "203.0.113.10",
          ...(token === "" ? {} : { authorization: `Bearer ${token}` }),
        },
        ...(json === undefined ? {} : { body: JSON.stringify(json) }),
      }),
      vars as never,
    );
    const text = await response.text();
    const body = JSON.parse(text) as {
      value?: Record<string, unknown>;
      error?: { code: string };
    };
    return {
      status: response.status,
      text,
      value: body.value ?? {},
      code: body.error?.code,
    };
  };
  for (const name of ["p", "q"])
    expect((await send(`${name}/provision`, {})).status).toBe(200);
  const device = async (project: string, role: MemberRole) => {
    const { secret } = await directory.mintInvite(project, role);
    const member = await directory.redeemInvite(secret, {
      issuer: ISSUER,
      subject: `user_${role}`,
    });
    const issued = await send(`${project}/devices`, {
      device: `${project}-${role}`,
      session: "s",
      ttlMs: 3_600_000,
      approver: member!.approver,
    });
    expect(issued.status).toBe(200);
    return String(issued.value.token);
  };
  return {
    vars,
    send,
    device,
    directoryDb,
    objectOf,
    reads: spyOn(directoryObject, "fetch"),
    organization: async (project = "p") =>
      (await send(`${project}/status`)).value.organization,
    orgs: () => directoryDb.query(`SELECT * FROM ${ORGS}`).all(),
    close: () => {
      directoryDb.close();
      for (const { db } of objects.values()) db.close();
    },
  };
}
const create = { createSlug: "acme", expectedGeneration: 0 };

test("every caller without the deployment admin token is refused before the directory is touched", async () => {
  const f = await fixture();
  try {
    const callers = {
      anonymous: "",
      "wrong token": "junk",
      "OAuth-shaped token": "a:b:c",
      member: await f.device("p", "member"),
      "member admin": await f.device("p", "admin"),
      "another project's member": await f.device("q", "member"),
    };
    for (const [name, token] of Object.entries(callers)) {
      f.reads.mockClear();
      const reply = await f.send("p/org/bind", create, token);
      expect([name, reply.status, f.reads.mock.calls.length]).toEqual([
        name,
        401,
        0,
      ]);
      const status = await f.send("p/status", undefined, token);
      expect(status.status).toBeGreaterThanOrEqual(401);
      expect(status.text).not.toContain("organization");
    }
    expect(f.orgs()).toEqual([]);
  } finally {
    f.close();
  }
});

test("an admin binds, replays and conflicts over HTTP, and status follows", async () => {
  const f = await fixture();
  try {
    expect(await f.organization()).toEqual({ state: "unbound" });
    const bound = await f.send("p/org/bind", create);
    expect(bound.status).toBe(200);
    const { orgId } = bound.value;
    const answer = { orgId, slug: "acme", assignmentGeneration: 1 };
    expect(bound.value).toEqual({ project: "p", ...answer, changed: true });
    expect(await f.organization()).toEqual({ state: "bound", ...answer });
    expect(await f.organization("q")).toEqual({ state: "unbound" });
    for (const body of [create, { orgId, expectedGeneration: 0 }]) {
      const replay = await f.send("p/org/bind", body);
      expect(replay.value).toEqual({ project: "p", ...answer, changed: false });
    }
    for (const [path, body, status, code] of [
      ["p", { ...create, createSlug: "other" }, 409, "INPUT_CONFLICT"],
      ["p", { ...create, expectedGeneration: 1 }, 409, "INPUT_CONFLICT"],
      ["q", create, 409, "INPUT_CONFLICT"],
      ["q", { orgId: "org_x", expectedGeneration: 0 }, 404, "NOT_FOUND"],
      ["q", { createSlug: "new" }, 400, "INPUT_INVALID"],
      [
        "q",
        { ...create, createSlug: "new", project: "p" },
        400,
        "INPUT_INVALID",
      ],
      ["q", { ...create, orgId }, 400, "INPUT_INVALID"],
    ] as const) {
      const reply = await f.send(`${path}/org/bind`, body);
      expect([body, reply.status, reply.code]).toEqual([body, status, code]);
      for (const secret of ["acme", String(orgId)])
        expect(reply.text).not.toContain(secret);
    }
    expect(f.orgs()).toHaveLength(1);
    const large = { ...create, createSlug: "a".repeat(2000) };
    expect((await f.send("p/org/bind", large)).text).toContain(
      "body is over 1024 bytes",
    );
    const joined = await f.send("q/org/bind", { orgId, expectedGeneration: 0 });
    expect(joined.value).toEqual({ project: "q", ...answer, changed: true });
  } finally {
    f.close();
  }
});

test("a project unknown to this server is refused and never created", async () => {
  const f = await fixture();
  try {
    expect(await f.organization()).toEqual({ state: "unbound" });
    f.reads.mockClear();
    const changes = () =>
      f.objectOf("ghost").db.query("SELECT total_changes() AS n").get();
    const tables = () =>
      f.objectOf("ghost").db.query("SELECT name FROM sqlite_schema").all();
    const before = [changes(), tables()];
    const reply = await f.send("ghost/org/bind", create);
    expect([reply.status, reply.code]).toEqual([404, "NOT_FOUND"]);
    expect(f.reads).toHaveBeenCalledTimes(0);
    expect([changes(), tables()]).toEqual(before);
    expect(f.orgs()).toEqual([]);
    expect((await f.send("ghost/status")).value.initialized).toBe(false);
  } finally {
    f.close();
  }
});

test("a damaged or missing directory is unavailable without details", async () => {
  const f = await fixture();
  try {
    await f.send("p/org/bind", create);
    f.directoryDb.run(`UPDATE ${ORGS} SET slug='Secret Damage'`);
    expect(await f.organization()).toEqual({ state: "unavailable" });
    const reply = await f.send("p/org/bind", create);
    expect([reply.status, reply.code]).toEqual([503, "UNAVAILABLE"]);
    expect(reply.text).not.toContain("Secret");
    const uncounted = await fixture();
    expect(await uncounted.organization()).toEqual({ state: "unbound" });
    uncounted.directoryDb.run(
      `INSERT INTO ${ORG_PROJECTS} (project, org_id, added_at) VALUES ('p', 'org_x', 1)`,
    );
    expect(await uncounted.organization()).toEqual({ state: "unavailable" });
    uncounted.close();
    const missing = await fixture(false);
    expect(await missing.organization()).toEqual({ state: "unavailable" });
    const refused = await missing.send("p/org/bind", create);
    expect([refused.status, refused.code]).toEqual([
      503,
      "AUTH_CONFIG_UNAVAILABLE",
    ]);
    missing.close();
  } finally {
    f.close();
  }
});

test("device enrollment refused for a missing organization works after the bind", async () => {
  const f = await fixture();
  try {
    const start = () =>
      f.send(
        "p/loginstart",
        { device: "laptop", session: "s", deviceKeyId: "a".repeat(64) },
        "",
      );
    expect((await start()).code).toBe("AUTH_CONFIG_UNAVAILABLE");
    const { value } = await f.send("p/org/bind", create);
    const started = await start();
    expect(started.status).toBe(200);
    expect(JSON.parse(started.text)).toMatchObject({
      scope: { zoneId: value.orgId, assignmentGeneration: 1 },
    });
  } finally {
    f.close();
  }
});

test("the self-hosted server does not know the path", () => {
  expect(parseRoute("POST", "/p/p/org/bind")).toMatchObject({
    kind: "unknown",
  });
});
