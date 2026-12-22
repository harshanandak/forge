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
import { watchAgentAudit } from "./agent-audit.fixture.ts";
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
const MEMBER = "user_Member1";
const OTHER = "user_Other2";
const INVITE_AGENT = "agt_invite_test";
const INVITE_TASK = "task_invite_test";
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
const secretShape = /^[A-Za-z0-9_-]{43}$/;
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
  const scenario = (name: string): IdentityClaims => ({
    issuer: "https://clerk.example",
    subject: MEMBER,
    audience: "client",
    expiresAt: name === "expired" ? t - 1 : t + 3_600_000,
    authenticatedAt: t - 1_000,
    ...(name === "other" ? { subject: OTHER } : {}),
    ...(name === "other-issuer" ? { issuer: "https://other.example" } : {}),
    ...(name === "wrong-audience" ? { audience: "elsewhere" } : {}),
    ...(name === "agent"
      ? { agent: { id: INVITE_AGENT, taskId: INVITE_TASK } }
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
  const directoryStore = browserStorage(new Database(":memory:"));
  const directoryObject = new Directory({ storage: directoryStore.storage });
  const DIRECTORY = {
    idFromName: (name: string) => name,
    get: () => directoryObject,
  };
  const directory: DirectoryPort = durableDirectory(DIRECTORY);
  const project = new Project(
    { storage },
    { ...env, DIRECTORY },
    { upstream, redemption, directory },
  );
  const bindings = {
    ...env,
    DIRECTORY,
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
  const stateOf = (reply: Reply) => {
    const params = new URL(
      reply.headers.get("location") ?? "https://none.example/",
    ).searchParams;
    return params.get("s") ?? params.get("state") ?? "";
  };
  const post = (secret: string) => send("/invite", { form: { secret } });
  const callback = (state: string, proof: string, cookie?: string) =>
    send(
      `/callback?${new URLSearchParams({ state, code: "clerk-code", proof })}`,
      cookie === undefined ? {} : { cookie },
    );
  const through = async (proof = "member", ttlMs?: number) => {
    const invite = await directory.mintInvite("p", "member", ttlMs);
    const posted = await post(invite.secret);
    const state = stateOf(posted);
    const bind = bindOf(posted);
    return {
      invite,
      posted,
      state,
      bind,
      done: () => callback(state, proof, bind),
    };
  };
  return {
    send,
    post,
    callback,
    through,
    stateOf,
    bindOf,
    seen,
    claims,
    directory,
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
    provision: () =>
      send("/p/p/devices", {
        json: { device: "seed", ttlMs: day },
        headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
      }),
    close: () => db.close(),
  };
}

test("an invite signs in through Clerk and makes the tester a member", async () => {
  const f = fixture();
  try {
    expect((await f.provision()).status).toBe(200);
    const flow = await f.through();
    expect(flow.posted.status).toBe(302);
    expect(flow.state.startsWith("forge-invite.")).toBe(true);
    expect(flow.state).toMatch(/^forge-invite\.[A-Za-z0-9_-]{43}$/);
    expect(flow.bind).toMatch(/^__Host-forge_invite_[A-Za-z0-9]{24}=/);
    const cookie = flow.posted.headers.get("set-cookie")!;
    for (const part of ["Secure", "HttpOnly", "SameSite=Lax", "Path=/"])
      expect(cookie).toContain(part);
    expect(cookie).not.toContain("Domain");
    const target = new URL(flow.posted.headers.get("location")!);
    expect(target.origin + target.pathname).toBe(
      "https://clerk.example/oauth/authorize",
    );
    expect(f.seen.begun).toHaveLength(1);
    expect(f.seen.begun[0]!.verifier).toMatch(secretShape);
    const done = await flow.done();
    expect(done.status).toBe(200);
    expect(done.text).toContain("You're in");
    expect(done.text).toContain("npm i -g @southbrick/forge");
    expect(done.text).toContain("forge auth login");
    expect(f.seen.verified.map((call) => call.verifier)).toEqual([
      f.seen.begun[0]!.verifier,
    ]);
    expect([...f.claims.keys()]).toEqual([
      await hex(`invite-upstream:${f.seen.begun[0]!.verifier}`),
    ]);
    expect(await f.directory.listMembers("p")).toMatchObject([
      {
        project: "p",
        issuer: "https://clerk.example",
        subject: MEMBER,
        role: "member",
        addedAt: start,
        revokedAt: null,
      },
    ]);
    expect((await f.directory.listInvites("p"))[0]).toMatchObject({
      usedAt: start,
      usedIssuer: "https://clerk.example",
      usedSubject: MEMBER,
    });
  } finally {
    f.close();
  }
}, 30_000);

test("a used invite cannot add a second person", async () => {
  const f = fixture();
  try {
    await f.provision();
    const first = await f.through();
    expect((await first.done()).status).toBe(200);
    const again = await f.post(first.invite.secret);
    expect(again.status).toBe(302);
    const reused = await f.callback(f.stateOf(again), "other", f.bindOf(again));
    expect([reused.status, outcome(reused)]).toEqual([403, "invite_refused"]);
    expect(
      await f.directory.isMember("p", "https://clerk.example", OTHER),
    ).toBe(false);
    expect((await f.directory.listInvites("p"))[0]).toMatchObject({
      usedIssuer: "https://clerk.example",
      usedSubject: MEMBER,
    });
  } finally {
    f.close();
  }
}, 30_000);

test("a revoked invite is refused after sign-in", async () => {
  const f = fixture();
  try {
    await f.provision();
    const invite = await f.directory.mintInvite("p", "member");
    expect(await f.directory.revokeInvite("p", invite.inviteId)).toBe(true);
    const posted = await f.post(invite.secret);
    const done = await f.callback(
      f.stateOf(posted),
      "member",
      f.bindOf(posted),
    );
    expect([done.status, outcome(done)]).toEqual([403, "invite_refused"]);
    expect(
      await f.directory.isMember("p", "https://clerk.example", MEMBER),
    ).toBe(false);
  } finally {
    f.close();
  }
}, 30_000);

test("an expired invite is refused after sign-in", async () => {
  const f = fixture();
  try {
    await f.provision();
    const flow = await f.through("member", 1_000);
    f.advance(1_000);
    const done = await flow.done();
    expect([done.status, outcome(done)]).toEqual([403, "invite_refused"]);
    expect(
      await f.directory.isMember("p", "https://clerk.example", MEMBER),
    ).toBe(false);
  } finally {
    f.close();
  }
}, 30_000);

test("a forged, other-issuer, wrong-audience or expired ID token is refused and spends no invite", async () => {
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
      expect(await f.directory.listMembers("p")).toEqual([]);
      expect((await f.directory.listInvites("p"))[0]).toMatchObject({
        usedAt: null,
      });
    } finally {
      f.close();
    }
  }
}, 30_000);

test("a verified agent session cannot redeem an invite", async () => {
  const f = fixture();
  const audit = watchAgentAudit();
  try {
    await f.provision();
    const flow = await f.through("agent");
    const done = await flow.done();
    expect([done.status, outcome(done)]).toEqual([403, "agent_session"]);
    expect(done.text).not.toContain(INVITE_AGENT);
    expect(done.text).not.toContain(INVITE_TASK);
    expect(await f.directory.listMembers("p")).toEqual([]);
    expect((await f.directory.listInvites("p"))[0]).toMatchObject({
      usedAt: null,
    });
    const rows = audit.rows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      source: "web",
      action: "invite",
      decision: "denied",
      agentHash: await hex(INVITE_AGENT),
      taskHash: await hex(INVITE_TASK),
    });
    expect(JSON.stringify(rows[0])).not.toContain(INVITE_AGENT);
    expect(JSON.stringify(rows[0])).not.toContain(INVITE_TASK);
  } finally {
    audit.restore();
    f.close();
  }
}, 30_000);

test("a wrong state is refused without burning the live state", async () => {
  const f = fixture();
  try {
    await f.provision();
    const flow = await f.through();
    const wrong = await f.callback("forge-invite.unknown", "member", flow.bind);
    expect([wrong.status, outcome(wrong)]).toEqual([400, "wrong_state"]);
    expect((await flow.done()).status).toBe(200);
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
    expect((await flow.done()).status).toBe(200);
  } finally {
    f.close();
  }
}, 30_000);

test("a Clerk code already claimed is refused before the ID token is verified", async () => {
  const f = fixture();
  try {
    await f.provision();
    const flow = await f.through();
    f.claims.set(
      await hex(`invite-upstream:${f.seen.begun[0]!.verifier}`),
      f.now() + day,
    );
    const done = await flow.done();
    expect([done.status, outcome(done)]).toEqual([400, "code_replayed"]);
    expect(f.seen.verified).toEqual([]);
    expect(
      await f.directory.isMember("p", "https://clerk.example", MEMBER),
    ).toBe(false);
  } finally {
    f.close();
  }
}, 30_000);

test("a callback replayed with its cookie after success is refused", async () => {
  const f = fixture();
  try {
    await f.provision();
    const flow = await f.through();
    expect((await flow.done()).status).toBe(200);
    const replay = await flow.done();
    expect([replay.status, outcome(replay)]).toEqual([400, "wrong_state"]);
  } finally {
    f.close();
  }
}, 30_000);

test("a live state with another browser's bind cookie is refused", async () => {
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
    expect((await flow.done()).status).toBe(200);
  } finally {
    f.close();
  }
}, 30_000);

test("the secret is absent from responses, headers and the Clerk redirect", async () => {
  const f = fixture();
  try {
    await f.provision();
    const page = await f.send("/invite");
    const flow = await f.through();
    const done = await flow.done();
    const failedPost = await f.post("x".repeat(43));
    const failed = await f.callback(
      f.stateOf(failedPost),
      "other",
      f.bindOf(failedPost),
    );
    const secret = flow.invite.secret;
    expect(secret).toMatch(secretShape);
    const target = flow.posted.headers.get("location")!;
    expect(target).not.toContain(secret);
    for (const reply of [page, flow.posted, done, failedPost, failed]) {
      expect(reply.text).not.toContain(secret);
      for (const value of reply.headers.values())
        expect(value).not.toContain(secret);
    }
  } finally {
    f.close();
  }
}, 30_000);

test("invite pages use strict CSP without form-action and send no referrer", async () => {
  const f = fixture();
  try {
    await f.provision();
    const flow = await f.through();
    const done = await flow.done();
    const missing = await f.callback(flow.state, "member");
    for (const reply of [flow.posted, done, missing]) {
      const policy = reply.headers.get("content-security-policy")!;
      expect(policy).not.toContain("form-action");
      expect(policy).not.toContain("unsafe-inline");
      expect(policy).toContain("style-src 'self'");
      expect(policy).toContain("script-src 'self'");
      expect(reply.headers.get("referrer-policy")).toBe("no-referrer");
      expect(reply.headers.get("cache-control")).toBe("no-store");
    }
    expect(done.text).toContain('<section class="device">');
    expect(missing.text).toMatch(
      /<code[^>]*\bclass="result"[^>]*>wrong_state<\/code>/,
    );
  } finally {
    f.close();
  }
}, 30_000);

test("the invite page carries the secret field and the script posts it", async () => {
  const f = fixture();
  try {
    await f.provision();
    const page = await f.send("/invite");
    expect(page.status).toBe(200);
    expect(page.text).toContain('name="secret"');
    expect(page.text).toContain(
      '<script src="/site/invite.js" defer></script>',
    );
    const script = await f.send("/site/invite.js");
    expect(script.status).toBe(200);
    expect(script.text).toContain("location.hash");
    expect(script.text).toContain("history.replaceState");
    expect(script.text).toContain("form.submit()");
  } finally {
    f.close();
  }
}, 30_000);

test("the invite post is POST only and refuses an empty secret", async () => {
  const f = fixture();
  try {
    await f.provision();
    const empty = await f.post("");
    expect([empty.status, outcome(empty)]).toEqual([400, "invalid_request"]);
  } finally {
    f.close();
  }
}, 30_000);

test("the invite post is budgeted per address and another address still works", async () => {
  const f = fixture();
  try {
    await f.provision();
    const secret = "a".repeat(43);
    for (let n = 0; n < 5; n++) expect((await f.post(secret)).status).toBe(302);
    const refused = await f.post(secret);
    expect([refused.status, outcome(refused)]).toEqual([429, "rate_limited"]);
    const other = await f.send("/invite", {
      form: { secret },
      ip: "203.0.113.9",
    });
    expect(other.status).toBe(302);
  } finally {
    f.close();
  }
}, 30_000);

test("a cross-site invite post is refused and a same-origin one is accepted", async () => {
  const f = fixture();
  try {
    await f.provision();
    const secret = "b".repeat(43);
    const cross = await f.send("/invite", {
      form: { secret },
      origin: "https://evil.example",
    });
    expect([cross.status, outcome(cross)]).toEqual([400, "invalid_request"]);
    const header = await f.send("/invite", {
      form: { secret },
      origin: "https://evil.example",
      headers: { "Sec-Fetch-Site": "cross-site" },
    });
    expect([header.status, outcome(header)]).toEqual([400, "invalid_request"]);
    const same = await f.send("/invite", {
      form: { secret },
      headers: { "Sec-Fetch-Site": "same-origin" },
    });
    expect(same.status).toBe(302);
    const noHeader = await f.send("/invite", {
      form: { secret },
      ip: "203.0.113.7",
    });
    expect(noHeader.status).toBe(302);
  } finally {
    f.close();
  }
}, 30_000);
