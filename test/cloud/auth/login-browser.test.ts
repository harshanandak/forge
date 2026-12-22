import { expect, mock, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Project } from "../../../cloud/src/project.ts";
import type { InviteUpstream } from "../../../cloud/src/auth/invite-browser.ts";
import {
  DIRECTORY_SCHEMA,
  durableDirectory,
  MEMBERS,
} from "../../../cloud/src/auth/directory.ts";
import { approverOf } from "../../../cloud/src/tokens.ts";
import type { IdentityClaims } from "../../../src/ports/identity.ts";
import { browserStorage } from "../browser-storage.fixture.ts";
import { watchAgentAudit } from "./agent-audit.fixture.ts";
import { testIdentityVerifier } from "../../contract/lib/identity-verifier.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: crypto.timingSafeEqual.bind(crypto),
  });
await mock.module("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
const { createConfiguredWorker, Directory } =
  await import("../../../cloud/src/adapters/workers-oauth/compose.ts");

const start = 1_800_000_000_000;
const day = 86_400_000;
const ORIGIN = "https://w.example";
const MEMBER = "user_Member1";
const OWNER = "user_Owner1";
const STRANGER = "user_Stranger";
const LOGIN_AGENT = "agt_login_test";
const LOGIN_TASK = "task_login_test";
const ISSUER = "https://clerk.example";
const vars: Record<string, string> = {
  FORGE_CLOUD_PROJECT: "p",
  DEVICE_LOGIN_HMAC_KEY: Buffer.alloc(32, 7).toString("base64url"),
  CLERK_ISSUER: "https://clerk.example",
  FORGE_OWNER_SUBJECT: "user_Owner1",
  CLERK_CLIENT_ID: "client",
  CLERK_REDIRECT_URI: `${ORIGIN}/callback`,
  FORGE_API_RESOURCE: ORIGIN,
  OAUTH_TIMEOUT_MS: "5000",
  ADMIN_TOKEN: "admin-secret",
};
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
const hex = async (value: string) =>
  Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
    ),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
const hexSync = (value: string) =>
  new Bun.CryptoHasher("sha256").update(value).digest("hex");

function fixture(env: Record<string, string> = vars) {
  let t = start;
  spyOn(Date, "now").mockImplementation(() => t);
  const db = new Database(":memory:");
  const { storage } = browserStorage(db);
  const seen = {
    begun: [] as { state: string; verifier?: string | undefined }[],
    verified: [] as { url: string; verifier?: string | undefined }[],
  };
  const claims = new Map<string, number>();
  const subjectOf = (name: string) =>
    name === "owner" ? OWNER : name === "stranger" ? STRANGER : MEMBER;
  const scenario = (name: string): IdentityClaims => ({
    issuer: ISSUER,
    subject: subjectOf(name),
    audience: "client",
    expiresAt: name === "expired" ? t - 1 : t + 3_600_000,
    authenticatedAt: t - 1_000,
    ...(name === "other-issuer" ? { issuer: "https://other.example" } : {}),
    ...(name === "wrong-audience" ? { audience: "elsewhere" } : {}),
    ...(name === "agent"
      ? { agent: { id: LOGIN_AGENT, taskId: LOGIN_TASK } }
      : {}),
  });
  const upstream: InviteUpstream = {
    begin: (state, verifier) => {
      seen.begun.push({ state, verifier });
      return Promise.resolve(
        `https://clerk.example/oauth/authorize?s=${state}`,
      );
    },
    verify: async (request, now, verifier) => {
      seen.verified.push({ url: request.url, verifier });
      const proof = new URL(request.url).searchParams.get("proof") ?? "";
      const known =
        proof === "forged" ? [] : ([[proof, scenario(proof)]] as const);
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
  const directoryDb = new Database(":memory:");
  const { storage: directoryStorage } = browserStorage(directoryDb);
  for (const statement of DIRECTORY_SCHEMA) directoryDb.run(statement);
  const directory = durableDirectory({
    idFromName: (name: string) => name,
    get: () => new Directory({ storage: directoryStorage }),
  });
  const member = (subject: string) =>
    directoryDb.run(
      `INSERT INTO ${MEMBERS} (project, issuer, subject, approver, role, invite_hash, added_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
      [
        "p",
        ISSUER,
        subject,
        hexSync(JSON.stringify([ISSUER, subject])),
        "member",
        "seed",
        start,
      ],
    );
  member(MEMBER);
  const project = new Project({ storage }, env, {
    upstream,
    redemption,
    directory,
  });
  const bindings = {
    ...env,
    PROJECTS: {
      idFromName: (name: string) => name,
      get: () => project,
    },
  };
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
    if (
      method === "POST" &&
      init.origin !== null &&
      headers.Origin === undefined
    )
      headers.Origin = init.origin ?? ORIGIN;
    const payload = init.form
      ? new URLSearchParams(init.form).toString()
      : init.json === undefined
        ? undefined
        : JSON.stringify(init.json);
    const request = new Request(`${ORIGIN}${path}`, {
      method,
      headers,
      ...(payload === undefined ? {} : { body: payload }),
    });
    const response = await worker.fetch(request, bindings as never);
    return {
      status: response.status,
      text: await response.text(),
      headers: response.headers,
    };
  }
  const bindOf = (reply: Reply) =>
    (reply.headers.get("set-cookie") ?? "").split(";")[0]!;
  const stateOf = (reply: Reply) =>
    new URL(
      reply.headers.get("location") ?? "https://none.example/",
    ).searchParams.get("s") ?? "";
  const login = () => send("/login", { form: {} });
  const callback = (state: string, proof: string, cookie?: string) =>
    send(
      `/callback?${new URLSearchParams({ state, code: "clerk-code", proof })}`,
      cookie === undefined ? {} : { cookie },
    );
  const portal = (cookie?: string) =>
    send("/portal", cookie === undefined ? {} : { cookie });
  const through = async (proof = "member") => {
    const posted = await login();
    const state = stateOf(posted);
    const bind = bindOf(posted);
    const done = () => callback(state, proof, bind);
    const signedIn = async () => {
      const reply = await done();
      return { reply, session: bindOf(reply) };
    };
    return { posted, state, bind, done, signedIn };
  };
  return {
    send,
    login,
    callback,
    portal,
    through,
    stateOf,
    bindOf,
    seen,
    claims,
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
    provision: () =>
      send("/p/p/devices", {
        json: { device: "seed", ttlMs: day },
        headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
      }),
    device: async (subject: string, id: string, name: string) => {
      const secret = "A".repeat(43);
      db.run(
        `INSERT INTO domain_cloud_tokens (id, hash, device, session, agent, harness, expires_at, approver) VALUES (?, ?, ?, ?, NULL, NULL, ?, ?)`,
        [
          id,
          await hex(secret),
          name,
          name,
          start + 30 * day,
          await approverOf({ issuer: ISSUER, subject }),
        ],
      );
      return { id, device: name, token: `fct_${id}.${secret}` };
    },
    claim: (token: string, name: string, subject: string) =>
      send(`/p/p/claim`, {
        json: {
          subject,
          holder: {
            actor: { kind: "agent", id: "builder" },
            session: { id: name, device: name },
          },
          ttlMs: day,
          requestId: subject,
        },
        headers: { authorization: `Bearer ${token}` },
      }),
    tokenRow: (id: string) =>
      db
        .query(
          "SELECT revoked_at, approver FROM domain_cloud_tokens WHERE id=?",
        )
        .get(id) as { revoked_at: number | null; approver: string } | null,
    lease: (subject: string) => {
      const row = db
        .query(
          "SELECT body FROM state_leases WHERE namespace='forge/work' AND subject=?",
        )
        .get(subject) as { body: string } | null;
      return row === null
        ? undefined
        : (JSON.parse(row.body) as { releasedAt?: string });
    },
    revokeDevice: (
      id: string,
      init: {
        cookie?: string;
        origin?: string | null;
        headers?: Record<string, string>;
        confirm?: string;
      } = {},
    ) =>
      send("/portal/revoke", {
        form: { id, confirm: init.confirm ?? "yes" },
        ...(init.cookie === undefined ? {} : { cookie: init.cookie }),
        ...(init.origin === undefined ? {} : { origin: init.origin }),
        ...(init.headers === undefined ? {} : { headers: init.headers }),
      }),
    close: () => {
      db.close();
      directoryDb.close();
    },
  };
}

test("sign-in sets the session cookie and /portal shows the subject", async () => {
  const f = fixture();
  try {
    await f.provision();
    const page = await f.send("/login");
    expect(page.status).toBe(200);
    expect(page.text).toContain('<form method="post" action="/login">');
    expect(page.text).toContain(">Sign in</button>");
    expect(page.text).not.toContain("<script>");
    expect(page.text).not.toContain("<svg");
    const flow = await f.through();
    expect(flow.posted.status).toBe(302);
    expect(flow.state).toMatch(/^forge-login\.[A-Za-z0-9_-]{43}$/);
    expect(flow.bind).toMatch(/^__Host-forge_login_[A-Za-z0-9]{24}=/);
    expect(flow.posted.headers.get("location")).toContain(
      "https://clerk.example/oauth/authorize",
    );
    const { reply, session } = await flow.signedIn();
    expect(reply.status).toBe(303);
    expect(reply.headers.get("location")).toBe("/portal");
    const cookie = reply.headers.get("set-cookie")!;
    expect(cookie).toMatch(/^__Host-forge_session=[A-Za-z0-9_-]{43}; /);
    for (const part of [
      "Path=/",
      "Secure",
      "HttpOnly",
      "SameSite=Lax",
      "Max-Age=28800",
    ])
      expect(cookie).toContain(part);
    expect(cookie).not.toContain("Domain");
    expect(session.startsWith("__Host-forge_session=")).toBe(true);
    expect([...f.claims.keys()]).toEqual([
      await hex(`login-upstream:${f.seen.begun[0]!.verifier}`),
    ]);
    const portal = await f.portal(session);
    expect(portal.status).toBe(200);
    expect(portal.text).toContain("Your devices");
    expect(portal.text).toContain(MEMBER);
    expect(portal.text).toContain("No device is signed in to this account");
    expect(portal.text).toContain('<form method="post" action="/logout">');
    expect(portal.text).toContain(">Sign out</button>");
  } finally {
    f.close();
  }
}, 30_000);

test("a wrong state is refused without burning the live state", async () => {
  const f = fixture();
  try {
    await f.provision();
    const flow = await f.through();
    const wrong = await f.callback("forge-login.unknown", "member", flow.bind);
    expect([wrong.status, outcome(wrong)]).toEqual([400, "wrong_state"]);
    expect((await flow.done()).status).toBe(303);
  } finally {
    f.close();
  }
}, 30_000);

test("a missing bind cookie is refused without burning the live state", async () => {
  const f = fixture();
  try {
    await f.provision();
    const flow = await f.through();
    const missing = await f.callback(flow.state, "member");
    expect([missing.status, outcome(missing)]).toEqual([400, "missing_cookie"]);
    expect(f.seen.verified).toEqual([]);
    expect((await flow.done()).status).toBe(303);
  } finally {
    f.close();
  }
}, 30_000);

test("a live state with another browser's bind cookie is refused and stays usable", async () => {
  const f = fixture();
  try {
    await f.provision();
    const flow = await f.through();
    const name = flow.bind.split("=")[0]!;
    const wrong = await f.callback(
      flow.state,
      "member",
      `${name}=${"x".repeat(43)}`,
    );
    expect([wrong.status, outcome(wrong)]).toEqual([400, "wrong_cookie"]);
    expect((await flow.done()).status).toBe(303);
  } finally {
    f.close();
  }
}, 30_000);

test("a callback replayed with its cookie after success gives wrong_state", async () => {
  const f = fixture();
  try {
    await f.provision();
    const flow = await f.through();
    expect((await flow.done()).status).toBe(303);
    const replay = await flow.done();
    expect([replay.status, outcome(replay)]).toEqual([400, "wrong_state"]);
  } finally {
    f.close();
  }
}, 30_000);

test("a forged, other-issuer, wrong-audience or expired ID token is refused", async () => {
  for (const proof of ["forged", "other-issuer", "wrong-audience", "expired"]) {
    const f = fixture();
    try {
      await f.provision();
      const flow = await f.through(proof);
      const done = await flow.done();
      expect([proof, done.status, outcome(done)]).toEqual([
        proof,
        401,
        "sign_in_failed",
      ]);
      expect(done.headers.get("set-cookie")).toBeNull();
      const portal = await f.portal(`__Host-forge_session=${"x".repeat(43)}`);
      expect(portal.status).toBe(303);
      expect(portal.headers.get("location")).toBe("/login");
    } finally {
      f.close();
    }
  }
}, 30_000);

test("a verified agent session cannot create a web session", async () => {
  const f = fixture();
  const audit = watchAgentAudit();
  try {
    await f.provision();
    const flow = await f.through("agent");
    const done = await flow.done();
    expect([done.status, outcome(done)]).toEqual([403, "agent_session"]);
    expect(done.headers.get("set-cookie")).toBeNull();
    expect(done.text).not.toContain(LOGIN_AGENT);
    expect(done.text).not.toContain(LOGIN_TASK);
    const rows = audit.rows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      source: "web",
      action: "login",
      decision: "denied",
      agentHash: await hex(LOGIN_AGENT),
      taskHash: await hex(LOGIN_TASK),
    });
    expect(JSON.stringify(rows[0])).not.toContain(LOGIN_AGENT);
    expect(JSON.stringify(rows[0])).not.toContain(LOGIN_TASK);
  } finally {
    audit.restore();
    f.close();
  }
}, 30_000);

test("an expired session redirects to /login", async () => {
  const f = fixture();
  try {
    await f.provision();
    const { session } = await (await f.through()).signedIn();
    expect((await f.portal(session)).status).toBe(200);
    f.advance(28_800_001);
    const portal = await f.portal(session);
    expect(portal.status).toBe(303);
    expect(portal.headers.get("location")).toBe("/login");
  } finally {
    f.close();
  }
}, 30_000);

test("a missing or tampered session cookie redirects to /login", async () => {
  const f = fixture();
  try {
    await f.provision();
    const { session } = await (await f.through()).signedIn();
    expect((await f.portal(session)).status).toBe(200);
    for (const cookie of [
      undefined,
      `__Host-forge_session=${"x".repeat(43)}`,
      "__Host-forge_session=",
    ]) {
      const portal = await f.portal(cookie);
      expect(portal.status).toBe(303);
      expect(portal.headers.get("location")).toBe("/login");
    }
  } finally {
    f.close();
  }
}, 30_000);

test("a cross-site sign-in post is refused and a same-origin one is accepted", async () => {
  const f = fixture();
  try {
    await f.provision();
    const cross = await f.send("/login", {
      form: {},
      origin: "https://evil.example",
    });
    expect([cross.status, outcome(cross)]).toEqual([400, "invalid_request"]);
    const header = await f.send("/login", {
      form: {},
      origin: "https://evil.example",
      headers: { "Sec-Fetch-Site": "cross-site" },
    });
    expect([header.status, outcome(header)]).toEqual([400, "invalid_request"]);
    const same = await f.send("/login", {
      form: {},
      headers: { "Sec-Fetch-Site": "same-origin" },
    });
    expect(same.status).toBe(302);
  } finally {
    f.close();
  }
}, 30_000);

test("logout refuses a cross-site post and invalidates the session server-side", async () => {
  const f = fixture();
  try {
    await f.provision();
    const { session } = await (await f.through()).signedIn();
    expect((await f.portal(session)).status).toBe(200);
    const cross = await f.send("/logout", {
      form: {},
      cookie: session,
      origin: "https://evil.example",
    });
    expect([cross.status, outcome(cross)]).toEqual([400, "invalid_request"]);
    expect((await f.portal(session)).status).toBe(200);
    const out = await f.send("/logout", { form: {}, cookie: session });
    expect(out.status).toBe(303);
    expect(out.headers.get("location")).toBe("/");
    expect(out.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(out.headers.get("set-cookie")).toContain("__Host-forge_session=;");
    const after = await f.portal(session);
    expect(after.status).toBe(303);
    expect(after.headers.get("location")).toBe("/login");
  } finally {
    f.close();
  }
}, 30_000);

test("one person keeps at most five live sessions and the oldest stops working", async () => {
  const f = fixture();
  try {
    await f.provision();
    const sessions: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      sessions.push((await (await f.through()).signedIn()).session);
      f.advance(61_000);
    }
    expect((await f.portal(sessions[0])).status).toBe(303);
    for (const session of sessions.slice(1))
      expect((await f.portal(session)).status).toBe(200);
  } finally {
    f.close();
  }
}, 30_000);

test("a session cookie already in the browser is never adopted at sign-in", async () => {
  const f = fixture();
  try {
    await f.provision();
    const flow = await f.through();
    const planted = "__Host-forge_session=planted-by-attacker";
    const done = await f.callback(
      flow.state,
      "member",
      `${flow.bind}; ${planted}`,
    );
    expect(done.status).toBe(303);
    expect(f.bindOf(done)).toMatch(/^__Host-forge_session=/);
    expect(f.bindOf(done)).not.toBe(planted);
    expect((await f.portal(planted)).status).toBe(303);
    expect((await f.portal(f.bindOf(done))).status).toBe(200);
  } finally {
    f.close();
  }
}, 30_000);

test("a sign-in post with neither Origin nor Sec-Fetch-Site is refused", async () => {
  const f = fixture();
  try {
    await f.provision();
    const refused = await f.send("/login", { form: {}, origin: null });
    expect([refused.status, outcome(refused)]).toEqual([
      400,
      "invalid_request",
    ]);
    expect(f.seen.begun).toHaveLength(0);
  } finally {
    f.close();
  }
}, 30_000);

test("every page and redirect uses strict CSP without form-action, no-store and no-referrer", async () => {
  const f = fixture();
  try {
    await f.provision();
    const page = await f.send("/login");
    const flow = await f.through();
    const { reply, session } = await flow.signedIn();
    const portal = await f.portal(session);
    const missing = await f.callback(flow.state, "member", flow.bind);
    const anonymous = await f.portal();
    const out = await f.send("/logout", { form: {}, cookie: session });
    for (const item of [
      page,
      flow.posted,
      reply,
      portal,
      missing,
      anonymous,
      out,
    ]) {
      const policy = item.headers.get("content-security-policy")!;
      expect(policy).not.toContain("form-action");
      expect(policy).not.toContain("unsafe-inline");
      expect(policy).toContain("style-src 'self'");
      expect(policy).toContain("script-src 'self'");
      expect(item.headers.get("referrer-policy")).toBe("no-referrer");
      expect(item.headers.get("cache-control")).toBe("no-store");
    }
  } finally {
    f.close();
  }
}, 30_000);

test("login and portal routes refuse the wrong methods", async () => {
  const f = fixture();
  try {
    await f.provision();
    const { session } = await (await f.through()).signedIn();
    const head = await f.send("/login", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.text).toBe("");
    const put = await f.send("/login", { method: "PUT", form: {} });
    expect([put.status, outcome(put)]).toEqual([405, "method_not_allowed"]);
    expect(put.headers.get("allow")).toContain("POST");
    const postPortal = await f.send("/portal", {
      method: "POST",
      cookie: session,
    });
    expect([postPortal.status, outcome(postPortal)]).toEqual([
      405,
      "method_not_allowed",
    ]);
    const headPortal = await f.send("/portal", {
      method: "HEAD",
      cookie: session,
    });
    expect(headPortal.status).toBe(200);
    expect(headPortal.text).toBe("");
    const getLogout = await f.send("/logout", { cookie: session });
    expect([getLogout.status, outcome(getLogout)]).toEqual([
      405,
      "method_not_allowed",
    ]);
  } finally {
    f.close();
  }
}, 30_000);

test("the person's own device is listed and revoking it releases its leases", async () => {
  const f = fixture();
  try {
    await f.provision();
    const { session } = await (await f.through()).signedIn();
    const own = await f.device(MEMBER, "0123456789abcdef", "laptop");
    const other = await f.device("user_Other1", "fedcba9876543210", "phone");
    expect((await f.claim(own.token, "laptop", "issue:own")).status).toBe(200);
    const page = await f.portal(session);
    expect(page.status).toBe(200);
    expect(page.text).toContain('<form method="post" action="/portal/revoke">');
    expect(page.text).toContain(`name="id" value="${own.id}"`);
    expect(page.text).toContain("laptop");
    expect(page.text).toContain("Expires");
    expect(page.text).toContain('name="confirm" value="yes"');
    expect(page.text).not.toContain(other.id);
    expect(page.text).not.toContain("phone");
    const revoked = await f.revokeDevice(own.id, { cookie: session });
    expect(revoked.status).toBe(303);
    expect(revoked.headers.get("location")).toBe("/portal");
    expect(f.tokenRow(own.id)?.revoked_at).toBe(f.now());
    expect(f.lease("issue:own")?.releasedAt).toBe(
      new Date(f.now()).toISOString(),
    );
    expect(f.tokenRow(other.id)?.revoked_at).toBeNull();
    const after = await f.portal(session);
    expect(after.status).toBe(200);
    expect(after.text).not.toContain(own.id);
  } finally {
    f.close();
  }
}, 30_000);

test("the owner sees the same device list without a directory membership", async () => {
  const f = fixture();
  try {
    await f.provision();
    const { session } = await (await f.through("owner")).signedIn();
    const own = await f.device(OWNER, "0123456789abcdef", "laptop");
    const page = await f.portal(session);
    expect(page.status).toBe(200);
    expect(page.text).toContain(own.id);
    expect((await f.revokeDevice(own.id, { cookie: session })).status).toBe(
      303,
    );
    expect(f.tokenRow(own.id)?.revoked_at).toBe(f.now());
  } finally {
    f.close();
  }
}, 30_000);

test("another person's device is neither listed nor revocable, and a refusal never says why", async () => {
  const f = fixture();
  try {
    await f.provision();
    const { session } = await (await f.through()).signedIn();
    const mine = await f.device(MEMBER, "0123456789abcdef", "laptop");
    const other = await f.device("user_Other1", "fedcba9876543210", "phone");
    expect((await f.portal(session)).text).not.toContain(other.id);
    const strangerToken = await f.revokeDevice(other.id, { cookie: session });
    expect(strangerToken.status).toBe(400);
    expect(strangerToken.text).toContain("Device not revoked");
    expect(f.tokenRow(other.id)?.revoked_at).toBeNull();
    expect((await f.revokeDevice(mine.id, { cookie: session })).status).toBe(
      303,
    );
    const again = await f.revokeDevice(mine.id, { cookie: session });
    const unknown = await f.revokeDevice("aaaaaaaaaaaaaaaa", {
      cookie: session,
    });
    expect([again.status, unknown.status]).toEqual([400, 400]);
    expect(again.text).toBe(strangerToken.text);
    expect(unknown.text).toBe(strangerToken.text);
    expect(again.text).not.toContain(mine.id);
    expect(again.text).not.toContain(other.id);
    expect(f.tokenRow(other.id)?.revoked_at).toBeNull();
  } finally {
    f.close();
  }
}, 30_000);

test("a Clerk identity that is neither owner nor member sees no devices and cannot revoke", async () => {
  const f = fixture();
  try {
    await f.provision();
    const { session } = await (await f.through("stranger")).signedIn();
    const own = await f.device(STRANGER, "0123456789abcdef", "laptop");
    const page = await f.portal(session);
    expect(page.status).toBe(403);
    expect(page.text).toContain("No access");
    expect(page.text).not.toContain(own.id);
    expect(page.text).not.toContain("laptop");
    expect(page.text).not.toContain('action="/portal/revoke"');
    const refused = await f.revokeDevice(own.id, { cookie: session });
    expect(refused.status).toBe(403);
    expect(refused.text).toContain("No access");
    expect(f.tokenRow(own.id)?.revoked_at).toBeNull();
  } finally {
    f.close();
  }
}, 30_000);

test("a missing or expired session, and a cross-site or header-less revoke, are refused", async () => {
  const f = fixture();
  try {
    await f.provision();
    const { session } = await (await f.through()).signedIn();
    const own = await f.device(MEMBER, "0123456789abcdef", "laptop");
    const sameSite = { "Sec-Fetch-Site": "same-origin" };
    const anonymous = await f.revokeDevice(own.id, { headers: sameSite });
    expect(anonymous.status).toBe(303);
    expect(anonymous.headers.get("location")).toBe("/login");
    const cross = await f.revokeDevice(own.id, {
      cookie: session,
      origin: "https://evil.example",
    });
    expect([cross.status, outcome(cross)]).toEqual([400, "invalid_request"]);
    const headerless = await f.revokeDevice(own.id, {
      cookie: session,
      origin: null,
    });
    expect([headerless.status, outcome(headerless)]).toEqual([
      400,
      "invalid_request",
    ]);
    const noHeader = await f.revokeDevice(own.id, {
      cookie: session,
      headers: { "Sec-Fetch-Site": "cross-site" },
    });
    expect([noHeader.status, outcome(noHeader)]).toEqual([
      400,
      "invalid_request",
    ]);
    const unconfirmed = await f.revokeDevice(own.id, {
      cookie: session,
      confirm: "no",
    });
    expect([unconfirmed.status, outcome(unconfirmed)]).toEqual([
      400,
      "invalid_request",
    ]);
    const wrongMethod = await f.send("/portal/revoke", { cookie: session });
    expect([wrongMethod.status, outcome(wrongMethod)]).toEqual([
      405,
      "method_not_allowed",
    ]);
    expect(wrongMethod.headers.get("allow")).toBe("POST");
    expect(f.tokenRow(own.id)?.revoked_at).toBeNull();
    expect((await f.portal(session)).status).toBe(200);
    f.advance(28_800_001);
    const expired = await f.revokeDevice(own.id, { cookie: session });
    expect(expired.status).toBe(303);
    expect(expired.headers.get("location")).toBe("/login");
    expect(f.tokenRow(own.id)?.revoked_at).toBeNull();
  } finally {
    f.close();
  }
}, 30_000);

test("the device page, its refusals and the revoke redirect carry strict CSP, no-store and no-referrer", async () => {
  const f = fixture();
  try {
    await f.provision();
    const { session } = await (await f.through()).signedIn();
    const own = await f.device(MEMBER, "0123456789abcdef", "laptop");
    const page = await f.portal(session);
    const revoked = await f.revokeDevice(own.id, { cookie: session });
    const refused = await f.revokeDevice("aaaaaaaaaaaaaaaa", {
      cookie: session,
    });
    const anonymous = await f.send("/portal", {});
    const badRequest = await f.revokeDevice(own.id, {
      cookie: session,
      origin: "https://evil.example",
    });
    for (const item of [page, revoked, refused, anonymous, badRequest]) {
      const policy = item.headers.get("content-security-policy")!;
      expect(policy).not.toContain("unsafe-inline");
      expect(policy).not.toContain("form-action");
      expect(policy).toContain("style-src 'self'");
      expect(policy).toContain("script-src 'self'");
      expect(item.headers.get("referrer-policy")).toBe("no-referrer");
      expect(item.headers.get("cache-control")).toBe("no-store");
    }
    expect(page.text).not.toContain("<svg");
    expect(page.text).not.toContain("<script>");
  } finally {
    f.close();
  }
}, 30_000);
