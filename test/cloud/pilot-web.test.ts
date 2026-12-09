import { expect, mock, setDefaultTimeout, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Project } from "../../cloud/src/project.ts";
import { Directory } from "../../cloud/src/adapters/workers-oauth/directory.ts";
import { durableDirectory } from "../../cloud/src/auth/directory.ts";
import type { InviteUpstream } from "../../cloud/src/auth/invite-browser.ts";
import { browserStorage } from "./browser-storage.fixture.ts";
import { testIdentityVerifier } from "../contract/lib/identity-verifier.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: crypto.timingSafeEqual.bind(crypto),
  });
setDefaultTimeout(15_000);
await mock.module("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
const { default: pilot } =
  await import("../../cloud/src/adapters/workers-oauth/compose.ts");

const start = 1_800_000_000_000;
const day = 86_400_000;
const ORIGIN = "https://w.example";
const ADMIN_TOKEN = "admin-secret";
const vars: Record<string, string> = {
  FORGE_CLOUD_PROJECT: "p",
  DEVICE_LOGIN_HMAC_KEY: Buffer.alloc(32, 7).toString("base64url"),
  CLERK_ISSUER: "https://clerk.example",
  FORGE_OWNER_SUBJECT: "user_Owner1",
  CLERK_CLIENT_ID: "client",
  CLERK_REDIRECT_URI: `${ORIGIN}/callback`,
  FORGE_API_RESOURCE: ORIGIN,
  OAUTH_TIMEOUT_MS: "5000",
  ADMIN_TOKEN,
};
interface Reply {
  status: number;
  text: string;
  headers: Headers;
}
interface Init {
  form?: Record<string, string>;
  json?: unknown;
  ip?: string | null;
  origin?: string | null;
  method?: string;
  headers?: Record<string, string>;
}

const errorCode = (reply: Reply) =>
  (JSON.parse(reply.text) as { error: { code: string } }).error.code;
const outcome = (reply: Reply) =>
  /<code[^>]*\bclass="result"[^>]*>([^<]+)<\/code>/.exec(reply.text)?.[1];

function fixture() {
  const t = start;
  const clock = spyOn(Date, "now").mockImplementation(() => t);
  const db = new Database(":memory:");
  const { storage } = browserStorage(db);
  const upstream: InviteUpstream = {
    begin: (state, _verifier) =>
      Promise.resolve(`https://clerk.example/oauth/authorize?s=${state}`),
    verify: (_request, now) =>
      testIdentityVerifier(new Map()).verify("", "client", now),
  };
  const claims = new Map<string, number>();
  const redemption = {
    claimOnce: (hash: string, until: number) => {
      if ((claims.get(hash) ?? 0) > t) return Promise.resolve(false);
      claims.set(hash, until);
      return Promise.resolve(true);
    },
  };
  const directoryDb = new Database(":memory:");
  const { storage: directoryStorage } = browserStorage(directoryDb);
  const directoryObject = new Directory({ storage: directoryStorage });
  const directory = durableDirectory({
    idFromName: (name: string) => name,
    get: () => directoryObject,
  });
  const project = new Project({ storage }, vars, {
    upstream,
    redemption,
    directory,
  });
  const bindings = {
    ...vars,
    PROJECTS: {
      idFromName: (name: string) => name,
      get: () => project,
    },
  };
  async function send(path: string, init: Init = {}): Promise<Reply> {
    const method =
      init.method ?? (init.form || init.json !== undefined ? "POST" : "GET");
    const headers: Record<string, string> = { ...init.headers };
    if (init.ip !== null)
      headers["CF-Connecting-IP"] = init.ip ?? "203.0.113.1";
    if (init.form)
      headers["Content-Type"] = "application/x-www-form-urlencoded";
    if (method === "POST" && init.origin !== null)
      headers.Origin = init.origin ?? ORIGIN;
    const payload = init.form
      ? new URLSearchParams(init.form).toString()
      : init.json === undefined
        ? undefined
        : JSON.stringify(init.json);
    const response = await pilot.fetch(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers,
        ...(payload === undefined ? {} : { body: payload }),
      }),
      bindings,
    );
    return {
      status: response.status,
      text: await response.text(),
      headers: response.headers,
    };
  }
  return {
    send,
    provision: () =>
      send("/p/p/devices", {
        json: { device: "seed", ttlMs: day },
        headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      }),
    close: () => {
      clock.mockRestore();
      db.close();
      directoryDb.close();
    },
  };
}

test("the deployed pilot serves the public pages and stylesheet", async () => {
  const f = fixture();
  try {
    for (const path of ["/", "/login", "/invite", "/uninvited"]) {
      const reply = await f.send(path);
      expect([path, reply.status]).toEqual([path, 200]);
      expect(reply.headers.get("content-type")).toBe(
        "text/html; charset=utf-8",
      );
      expect(reply.text).toContain("<!doctype html>");
    }
    const css = await f.send("/site/forge.css");
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(css.text.length).toBeGreaterThan(0);
  } finally {
    f.close();
  }
});

test("login and invite posts redirect to Clerk with bind cookies", async () => {
  const f = fixture();
  try {
    expect((await f.provision()).status).toBe(200);
    const login = await f.send("/login", { form: {} });
    expect(login.status).toBe(302);
    expect(login.headers.get("location")).toContain(
      "https://clerk.example/oauth/authorize",
    );
    expect(login.headers.get("set-cookie")).toMatch(
      /^__Host-forge_login_[0-9a-f]{24}=[A-Za-z0-9_-]{43}; /,
    );
    const invite = await f.send("/invite", {
      form: { secret: "A".repeat(43) },
    });
    expect(invite.status).toBe(302);
    expect(invite.headers.get("location")).toContain(
      "https://clerk.example/oauth/authorize",
    );
    expect(invite.headers.get("set-cookie")).toMatch(
      /^__Host-forge_invite_[0-9a-f]{24}=[A-Za-z0-9_-]{43}; /,
    );
  } finally {
    f.close();
  }
});

test("login and invite callbacks reach the project through the pilot", async () => {
  const f = fixture();
  try {
    expect((await f.provision()).status).toBe(200);
    const login = await f.send("/login", { form: {} });
    const invite = await f.send("/invite", {
      form: { secret: "A".repeat(43) },
    });
    for (const [posted, family] of [
      [login, "login"],
      [invite, "invite"],
    ] as const) {
      const query = new URLSearchParams({
        state: `forge-${family}.unknown`,
        code: "clerk-code",
      });
      const wrong = await f.send(`/callback?${query}`, {
        headers: {
          Cookie: (posted.headers.get("set-cookie") ?? "").split(";")[0]!,
        },
      });
      expect([wrong.status, outcome(wrong)]).toEqual([400, "wrong_state"]);
    }
  } finally {
    f.close();
  }
});

test("OAuth protocol routes and the phone app stay closed on the pilot", async () => {
  const f = fixture();
  try {
    for (const path of [
      "/authorize",
      "/oauth/token",
      "/oauth/revoke",
      "/register",
      "/callback",
      "/.well-known/oauth-protected-resource",
    ]) {
      const reply = await f.send(path);
      expect([path, reply.status, errorCode(reply)]).toEqual([
        path,
        503,
        "AUTH_CONFIG_UNAVAILABLE",
      ]);
    }
    for (const path of ["/app/", "/app/sign-in", "/app/x"]) {
      const reply = await f.send(path);
      expect([path, reply.status, errorCode(reply)]).toEqual([
        path,
        404,
        "UNKNOWN_COMMAND",
      ]);
    }
  } finally {
    f.close();
  }
});

test("the portal redirects a browser without a session to login", async () => {
  const f = fixture();
  try {
    expect((await f.provision()).status).toBe(200);
    const reply = await f.send("/portal");
    expect(reply.status).toBe(303);
    expect(reply.headers.get("location")).toBe("/login");
  } finally {
    f.close();
  }
});

test("OAuth metadata stays closed on the pilot", async () => {
  const f = fixture();
  try {
    const reply = await f.send("/.well-known/oauth-authorization-server");
    expect(reply.status).toBe(503);
    expect(JSON.parse(reply.text)).toEqual({
      error: {
        code: "AUTH_CONFIG_UNAVAILABLE",
        variable: "OAUTH_COMPOSITION",
        message: "OAuth configuration unavailable",
      },
    });
  } finally {
    f.close();
  }
});

test("project admin routes still refuse callers without the admin token", async () => {
  const f = fixture();
  try {
    const missing = await f.send("/p/p/status");
    expect(missing.status).toBe(401);
    expect(errorCode(missing)).toBe("AUTH_REQUIRED");
    const wrong = await f.send("/p/p/status", {
      headers: { authorization: "Bearer not-the-admin" },
    });
    expect(wrong.status).toBe(401);
    expect(errorCode(wrong)).toBe("AUTH_INVALID");
  } finally {
    f.close();
  }
});
