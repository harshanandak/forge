import { expect, mock, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Project } from "../../../cloud/src/project.ts";
import { Directory } from "../../../cloud/src/adapters/workers-oauth/directory.ts";
import {
  durableDirectory,
  type DirectoryPort,
} from "../../../cloud/src/auth/directory.ts";
import type { InviteUpstream } from "../../../cloud/src/auth/invite-browser.ts";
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
const MEMBER = "user_Member1";
const CLAIMS_ISSUER = "https://clerk.example";
const vars: Record<string, string> = {
  FORGE_CLOUD_PROJECT: "p",
  DEVICE_LOGIN_HMAC_KEY: Buffer.alloc(32, 7).toString("base64url"),
  CLERK_ISSUER: CLAIMS_ISSUER,
  FORGE_OWNER_SUBJECT: "user_Owner1",
  CLERK_CLIENT_ID: "client",
  CLERK_REDIRECT_URI: `${ORIGIN}/callback`,
  FORGE_API_RESOURCE: ORIGIN,
  OAUTH_TIMEOUT_MS: "5000",
  ADMIN_TOKEN,
};
const secretShape = /^[A-Za-z0-9_-]{43}$/;
const inviteIdShape = /^[0-9a-f]{64}$/;
interface Reply {
  status: number;
  text: string;
  headers: Headers;
}
interface Init {
  form?: Record<string, string>;
  json?: unknown;
  cookie?: string;
  ip?: string | null;
  origin?: string | null;
  method?: string;
  headers?: Record<string, string>;
}
type Fetcher = { fetch: (request: Request, env: never) => Promise<Response> };
const outcome = (reply: Reply): string =>
  /<code[^>]*\bclass="result"[^>]*>([^<]+)<\/code>/.exec(reply.text)?.[1] ??
  (JSON.parse(reply.text) as { error: { code: string } }).error.code;
const body = (reply: Reply) =>
  JSON.parse(reply.text) as {
    ok?: boolean;
    value?: Record<string, unknown>;
    error?: { code: string; message: string };
  };

function fixture(bound = true) {
  let t = start;
  spyOn(Date, "now").mockImplementation(() => t);
  const db = new Database(":memory:");
  const { storage } = browserStorage(db);
  const seen = {
    begun: [] as { state: string; verifier?: string | undefined }[],
  };
  const claims = new Map<string, number>();
  const scenario = (): IdentityClaims => ({
    issuer: CLAIMS_ISSUER,
    subject: MEMBER,
    audience: "client",
    expiresAt: t + 3_600_000,
    authenticatedAt: t - 1_000,
  });
  const upstream: InviteUpstream = {
    begin: (state, verifier) => {
      seen.begun.push({ state, verifier });
      return Promise.resolve(
        `https://clerk.example/oauth/authorize?s=${state}`,
      );
    },
    verify: async (request, now) => {
      const proof = new URL(request.url).searchParams.get("proof") ?? "";
      const result = await testIdentityVerifier(
        new Map([[proof, scenario()]]),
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
  const directoryStore = browserStorage(new Database(":memory:"));
  const directoryObject = new Directory({ storage: directoryStore.storage });
  const DIRECTORY = {
    idFromName: (name: string) => name,
    get: () => directoryObject,
  };
  const directory: DirectoryPort | undefined = bound
    ? durableDirectory(DIRECTORY)
    : undefined;
  const kv = new Map<string, string>();
  const oauthNamespace = {
    idFromName: (name: string) => name,
    get: () => ({ fetch: () => Promise.resolve(Response.json({})) }),
  };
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
  const bindings = {
    ...vars,
    OAUTH_KV,
    CODE_REDEMPTION: oauthNamespace,
    GRANT_STATE: oauthNamespace,
    ...(bound ? { DIRECTORY } : {}),
    PROJECTS: {
      idFromName: (name: string) => name,
      get: () => project,
    },
  };
  const project = new Project({ storage }, bindings, {
    upstream,
    redemption,
    ...(directory === undefined ? {} : { directory }),
  });
  const worker: Fetcher = createConfiguredWorker();
  async function send(path: string, init: Init = {}): Promise<Reply> {
    const method =
      init.method ?? (init.form || init.json !== undefined ? "POST" : "GET");
    const headers: Record<string, string> = { ...init.headers };
    if (init.ip !== null)
      headers["CF-Connecting-IP"] = init.ip ?? "203.0.113.1";
    if (init.cookie) headers.Cookie = init.cookie;
    if (init.form)
      headers["Content-Type"] = "application/x-www-form-urlencoded";
    if (method === "POST" && init.origin !== null)
      headers.Origin = init.origin ?? ORIGIN;
    const payload = init.form
      ? new URLSearchParams(init.form).toString()
      : init.json === undefined
        ? undefined
        : JSON.stringify(init.json);
    const response = await worker.fetch(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers,
        ...(payload === undefined ? {} : { body: payload }),
      }),
      bindings as never,
    );
    return {
      status: response.status,
      text: await response.text(),
      headers: response.headers,
    };
  }
  const admin = (
    path: string,
    init: Init = {},
    token: string | null = ADMIN_TOKEN,
  ) =>
    send(path, {
      ...init,
      headers: {
        ...init.headers,
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      },
    });
  const bindOf = (reply: Reply) =>
    (reply.headers.get("set-cookie") ?? "").split(";")[0]!;
  const stateOf = (reply: Reply) => {
    const params = new URL(
      reply.headers.get("location") ?? "https://none.example/",
    ).searchParams;
    return params.get("s") ?? params.get("state") ?? "";
  };
  const callback = (state: string, proof: string, cookie: string) =>
    send(
      `/callback?${new URLSearchParams({ state, code: "clerk-code", proof })}`,
      { cookie },
    );
  const chain = (reply: Reply, proof = "member"): Reply | Promise<Reply> => {
    const state = stateOf(reply);
    return state === "" ? reply : callback(state, proof, bindOf(reply));
  };
  const mint = async () => {
    const reply = await admin("/p/p/invites", { json: {} });
    expect(reply.status).toBe(201);
    const value = body(reply).value as {
      inviteId: string;
      url: string;
      expiresAt: number;
    };
    return { ...value, secret: value.url.split("#")[1]!, reply };
  };
  const redeem = async (secret: string) =>
    chain(await send("/invite", { form: { secret } }));
  const admit = async () => {
    const invite = await mint();
    expect((await redeem(invite.secret)).status).toBe(200);
  };
  let addresses = 0;
  const fresh = () => `198.18.0.${++addresses}`;
  const begin = (ip = fresh()) =>
    send("/p/p/loginstart", {
      json: { device: "laptop-1", session: "codex:one" },
      ip,
    });
  const ticketFor = (shown: Reply, action: "approve" | "deny") =>
    new RegExp(
      `action="/device/${action}"><input type="hidden" name="csrf" value="[^"]*"><input type="hidden" name="ticket" value="([^"]+)"`,
    ).exec(shown.text)?.[1] ?? "";
  const device = async (proof = "member") => {
    const ip = fresh();
    const login = body(await begin(ip)) as unknown as {
      user_code: string;
      device_code: string;
    };
    const page = await send("/device", { ip });
    const csrf =
      /__Host-forge_device=([^;]+)/.exec(
        page.headers.get("set-cookie") ?? "",
      )?.[1] ?? "";
    const cookie = `__Host-forge_device=${csrf}`;
    const shown = await send("/device", {
      form: { csrf, code: login.user_code },
      cookie,
      ip,
    });
    const challenge =
      /name="challenge" value="([^"]*)"/.exec(shown.text)?.[1] ?? "";
    const decision = await send("/device/approve", {
      form: {
        csrf,
        ticket: ticketFor(shown, "approve"),
        confirm: "yes",
        challenge,
      },
      cookie,
      ip,
    });
    return {
      login,
      decision,
      done: () => chain(decision, proof),
    };
  };
  return {
    send,
    admin,
    mint,
    redeem,
    admit,
    device,
    directory,
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
    provision: () =>
      admin("/p/p/devices", { json: { device: "seed", ttlMs: day } }),
    close: () => db.close(),
  };
}

test("an admin token mints an invite whose secret appears only in that response", async () => {
  const f = fixture();
  try {
    expect((await f.provision()).status).toBe(200);
    const minted = await f.mint();
    expect(minted.inviteId).toMatch(inviteIdShape);
    expect(minted.url).toBe(`${ORIGIN}/invite#${minted.secret}`);
    expect(minted.secret).toMatch(secretShape);
    expect(minted.expiresAt).toBe(start + 7 * day);
    const listed = await f.admin("/p/p/invites");
    expect(listed.status).toBe(200);
    expect(body(listed).value).toEqual({
      invites: [
        {
          inviteId: minted.inviteId,
          project: "p",
          role: "member",
          createdAt: start,
          expiresAt: start + 7 * day,
          usedAt: null,
          usedIssuer: null,
          usedSubject: null,
          revokedAt: null,
        },
      ],
    });
    expect(listed.text).not.toContain(minted.secret);
    const timed = await f.admin("/p/p/invites", { json: { ttlDays: 3 } });
    expect(timed.status).toBe(201);
    expect((body(timed).value as { expiresAt: number }).expiresAt).toBe(
      start + 3 * day,
    );
    const mintedSecret = (body(timed).value as { url: string }).url.split(
      "#",
    )[1]!;
    expect(mintedSecret).toMatch(secretShape);
    expect((await f.admin("/p/p/invites")).text).not.toContain(mintedSecret);
    const tooLong = await f.admin("/p/p/invites", { json: { ttlDays: 31 } });
    expect([tooLong.status, outcome(tooLong)]).toEqual([400, "INPUT_INVALID"]);
  } finally {
    f.close();
  }
}, 30_000);

test("every admin route needs the admin token and refuses another project's data", async () => {
  const f = fixture();
  try {
    expect((await f.provision()).status).toBe(200);
    const minted = await f.mint();
    const routes: { path: string; init: Init }[] = [
      { path: "/p/p/invites", init: {} },
      { path: "/p/p/invites", init: { json: {} } },
      { path: "/p/p/invites/revoke", init: { json: {} } },
      { path: "/p/p/members", init: {} },
      {
        path: "/p/p/invites/revoke",
        init: { json: { inviteId: minted.inviteId } },
      },
      {
        path: "/p/p/members/revoke",
        init: { json: { issuer: CLAIMS_ISSUER, subject: MEMBER } },
      },
    ];
    for (const route of routes) {
      const missing = await f.admin(route.path, route.init, null);
      expect([route.path, missing.status, outcome(missing)]).toEqual([
        route.path,
        401,
        "AUTH_REQUIRED",
      ]);
      const wrong = await f.admin(route.path, route.init, "not-the-admin");
      expect([route.path, wrong.status, outcome(wrong)]).toEqual([
        route.path,
        401,
        "AUTH_INVALID",
      ]);
    }
    expect((await f.admin("/p/p/invites")).status).toBe(200);
    expect((await f.admin("/p/p/members")).status).toBe(200);
    expect((await f.admin("/p/q/invites")).text).toBe(
      '{"ok":true,"value":{"invites":[]}}',
    );
    expect((await f.admin("/p/q/members")).text).toBe(
      '{"ok":true,"value":{"members":[]}}',
    );
    const other = await f.admin("/p/q/invites/revoke", {
      json: { inviteId: minted.inviteId },
    });
    expect(body(other).value).toEqual({ revoked: false });
    expect((await f.directory!.listInvites("p"))[0]).toMatchObject({
      revokedAt: null,
      usedAt: null,
    });
    expect((await f.redeem(minted.secret)).status).toBe(200);
  } finally {
    f.close();
  }
}, 30_000);

test("no directory binding answers 503 on every admin route", async () => {
  const f = fixture(false);
  try {
    expect((await f.provision()).status).toBe(200);
    const calls: { path: string; init: Init }[] = [
      { path: "/p/p/invites", init: {} },
      { path: "/p/p/invites", init: { json: {} } },
      { path: "/p/p/members", init: {} },
      { path: "/p/p/invites/revoke", init: { json: { inviteId: "a" } } },
      {
        path: "/p/p/members/revoke",
        init: { json: { issuer: CLAIMS_ISSUER, subject: MEMBER } },
      },
    ];
    for (const call of calls) {
      const reply = await f.admin(call.path, call.init);
      expect([call.path, reply.status, outcome(reply)]).toEqual([
        call.path,
        503,
        "AUTH_CONFIG_UNAVAILABLE",
      ]);
    }
  } finally {
    f.close();
  }
}, 30_000);

test("an unknown two-segment route still answers the route 404", async () => {
  const f = fixture();
  try {
    expect((await f.provision()).status).toBe(200);
    for (const path of ["/p/p/status/x", "/p/p/x/status", "/p/p/revoke/x"]) {
      const reply = await f.admin(path);
      expect([path, reply.status, outcome(reply)]).toEqual([
        path,
        404,
        "UNKNOWN_COMMAND",
      ]);
      expect((body(reply).error as { message: string }).message).toBe(
        "Routes are /p/<projectId>/<route>",
      );
    }
  } finally {
    f.close();
  }
}, 30_000);

test("a minted invite makes its redeemer a member, and revoking the member stops device approval", async () => {
  const f = fixture();
  try {
    expect((await f.provision()).status).toBe(200);
    const invite = await f.mint();
    const done = await f.redeem(invite.secret);
    expect(done.status).toBe(200);
    expect(done.text).toContain("You're in");
    const members = await f.admin("/p/p/members");
    const listed = (
      body(members).value as {
        members: {
          approver: string;
          project: string;
          issuer: string;
          subject: string;
          role: string;
          addedAt: number;
          revokedAt: number | null;
        }[];
      }
    ).members;
    expect(listed).toHaveLength(1);
    const { approver, ...rest } = listed[0]!;
    expect(approver).toMatch(/^[0-9a-f]{64}$/);
    expect(rest).toEqual({
      project: "p",
      issuer: CLAIMS_ISSUER,
      subject: MEMBER,
      role: "member",
      addedAt: start,
      revokedAt: null,
    });
    const before = await f.device();
    expect([(await before.done()).status]).toEqual([200]);
    const revoked = await f.admin("/p/p/members/revoke", {
      json: { issuer: CLAIMS_ISSUER, subject: MEMBER },
    });
    expect(revoked.status).toBe(200);
    const value = body(revoked).value as {
      member: { approver: string };
      devices: { ok: boolean };
    };
    expect(value.member.approver).toMatch(/^[0-9a-f]{64}$/);
    expect(value.devices.ok).toBe(true);
    const after = await f.device();
    const refused = await after.done();
    expect([refused.status, outcome(refused)]).toEqual([403, "AUTH_FORBIDDEN"]);
    const again = await f.admin("/p/p/members/revoke", {
      json: { issuer: CLAIMS_ISSUER, subject: MEMBER },
    });
    expect(again.status).toBe(200);
    expect(await f.directory!.listMembers("p")).toMatchObject([
      { subject: MEMBER, revokedAt: start },
    ]);
  } finally {
    f.close();
  }
}, 30_000);

test("a revoked member is re-admitted only by an invite minted after the revocation", async () => {
  const f = fixture();
  try {
    expect((await f.provision()).status).toBe(200);
    const stale = await f.mint();
    const first = await f.mint();
    expect((await f.redeem(first.secret)).status).toBe(200);
    const revoked = await f.admin("/p/p/members/revoke", {
      json: { issuer: CLAIMS_ISSUER, subject: MEMBER },
    });
    expect(revoked.status).toBe(200);
    const refusedStale = await f.redeem(stale.secret);
    expect([refusedStale.status, outcome(refusedStale)]).toEqual([
      403,
      "invite_refused",
    ]);
    expect(await f.directory!.listMembers("p")).toMatchObject([
      { subject: MEMBER, revokedAt: start },
    ]);
    f.advance(1_000);
    const fresh = await f.mint();
    const reAdmitted = await f.redeem(fresh.secret);
    expect(reAdmitted.status).toBe(200);
    expect(await f.directory!.listMembers("p")).toMatchObject([
      { subject: MEMBER, revokedAt: null, addedAt: start },
    ]);
    const approved = await f.device();
    expect([(await approved.done()).status]).toEqual([200]);
  } finally {
    f.close();
  }
}, 30_000);

test("the admin member routes reach the directory without the Clerk configuration", async () => {
  const { Project: Composed } =
    await import("../../../cloud/src/adapters/workers-oauth/compose.ts");
  const directoryObject = new Directory({
    storage: browserStorage(new Database(":memory:")).storage,
  });
  const project = new Composed(
    { storage: browserStorage(new Database(":memory:")).storage },
    {
      FORGE_CLOUD_PROJECT: "p",
      ADMIN_TOKEN,
      DIRECTORY: {
        idFromName: (name: string) => name,
        get: () => directoryObject,
      },
    },
  );
  const reply = await project.fetch(new Request(`${ORIGIN}/p/p/members`));
  expect([reply.status, await reply.json()]).toEqual([
    200,
    { ok: true, value: { members: [] } },
  ]);
}, 30_000);

test("an unknown two-segment route answers the route 404 without the Clerk configuration", async () => {
  const worker: Fetcher = createConfiguredWorker();
  for (const path of ["/p/p/x/status", "/p/p/status/x"]) {
    const response = await worker.fetch(
      new Request(`${ORIGIN}${path}`, {
        headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      }),
      { FORGE_CLOUD_PROJECT: "p", ADMIN_TOKEN } as never,
    );
    expect([path, response.status]).toEqual([path, 404]);
  }
}, 30_000);
