import { timingSafeEqual } from "node:crypto";
import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Directory } from "../../cloud/src/adapters/workers-oauth/directory.ts";
import {
  durableDirectory,
  type DirectoryPort,
} from "../../cloud/src/auth/directory.ts";
import { Project } from "../../cloud/src/project.ts";
import type { DurableState } from "../../cloud/src/store.ts";
import { createWorker } from "../../cloud/src/worker.ts";
import type { IdentityClaims } from "../../src/ports/identity.ts";
import { browserStorage } from "./browser-storage.fixture.ts";
import { testIdentityVerifier } from "../contract/lib/identity-verifier.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const ORIGIN = "https://w.example";
const ISSUER = "https://clerk.example";
const OWNER = "user_Owner1";
const MEMBER = "user_Member1";
const COOKIE = "__Host-forge_device";
const start = 1_800_000_000_000;
const vars: Record<string, string> = {
  FORGE_CLOUD_PROJECT: "alpha",
  FORGE_V3_PROJECTS: "alpha,beta",
  DEVICE_LOGIN_HMAC_KEY: Buffer.alloc(32, 7).toString("base64url"),
  V3_SEAL_KEY: Buffer.alloc(32, 9).toString("base64url"),
  CLERK_ISSUER: ISSUER,
  FORGE_OWNER_SUBJECT: OWNER,
  CLERK_CLIENT_ID: "client",
  CLERK_REDIRECT_URI: `${ORIGIN}/callback`,
  ADMIN_TOKEN: "admin-secret",
  FORGE_CLOUD_ID_PREFIX: "forge",
};

interface Reply {
  status: number;
  text: string;
  headers: Headers;
  body: Record<string, unknown>;
}

function fixture() {
  let t = start;
  spyOn(Date, "now").mockImplementation(() => t);
  const directoryStore = browserStorage(new Database(":memory:"));
  const directoryObject = new Directory({ storage: directoryStore.storage });
  const directoryState = { failApprover: false };
  const directoryStub = {
    fetch: (request: Request) => {
      if (
        directoryState.failApprover &&
        new URL(request.url).pathname === "/approver-member"
      ) {
        directoryState.failApprover = false;
        return Promise.reject(new Error("directory unavailable"));
      }
      return directoryObject.fetch(request);
    },
  };
  const directoryNamespace = {
    idFromName: (name: string) => name,
    get: () => directoryStub,
  };
  const directoryPort: DirectoryPort = durableDirectory(directoryNamespace);
  const claims = new Map<string, number>();
  const scenario = (proof: string): IdentityClaims => ({
    issuer: ISSUER,
    subject: proof === "member" ? MEMBER : OWNER,
    audience: "client",
    expiresAt: t + 3_600_000,
    authenticatedAt: t - 1_000,
  });
  const upstream = {
    begin: (state: string) =>
      Promise.resolve(`https://clerk.example/authorize?state=${state}`),
    verify: async (request: Request, now: number) => {
      const proof = new URL(request.url).searchParams.get("proof") ?? "";
      const result = await testIdentityVerifier(
        new Map([[proof, scenario(proof)]]),
      ).verify(proof, "client", now);
      return {
        ...result,
        ...(result.ok ? { verifiedAudience: result.identity.audience } : {}),
      };
    },
  };
  const redemption = {
    claimOnce: (hash: string, until: number) => {
      if ((claims.get(hash) ?? 0) > t) return Promise.resolve(false);
      claims.set(hash, until);
      return Promise.resolve(true);
    },
  };
  const reached: string[] = [];
  const projects: Record<string, Project> = {};
  const storages: Record<string, DurableState["storage"]> = {};
  const bindings = {
    ...vars,
    DIRECTORY: directoryNamespace,
    PROJECTS: {
      idFromName: (name: string) => name,
      get: (id: unknown) => {
        reached.push(String(id));
        return (
          projects[String(id)] ?? {
            fetch: () => Promise.resolve(new Response("{}", { status: 404 })),
          }
        );
      },
    },
  };
  const makeProject = (name: string): Project => {
    const { storage } = browserStorage(new Database(":memory:"));
    storages[name] = storage;
    const context = {
      storage,
      testV3: true,
      id: { toString: () => name },
      sockets: {
        accept: () => {},
        open: () => [],
        autoResponse: () => {},
      },
      socketPair: () => {
        throw new Error("no socket pair in this fixture");
      },
      socketResponse: () => new Response(null, { status: 101 }),
    } as unknown as DurableState;
    const project = new Project(context, bindings, {
      upstream,
      redemption,
      directory: directoryPort,
    });
    projects[name] = project;
    return project;
  };
  makeProject("alpha");
  makeProject("beta");
  const worker = createWorker();
  const admin = { authorization: `Bearer ${vars.ADMIN_TOKEN}` };
  async function send(
    path: string,
    init: {
      method?: string;
      json?: unknown;
      form?: Record<string, string>;
      headers?: Record<string, string>;
    } = {},
  ): Promise<Reply> {
    const headers: Record<string, string> = {
      "CF-Connecting-IP": "203.0.113.1",
      ...init.headers,
    };
    let payload: string | undefined;
    if (init.form !== undefined) {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      headers.Origin ??= ORIGIN;
      payload = new URLSearchParams(init.form).toString();
    } else if (init.json !== undefined) {
      payload = JSON.stringify(init.json);
    }
    const response = await worker.fetch(
      new Request(`${ORIGIN}${path}`, {
        method: init.method ?? (payload === undefined ? "GET" : "POST"),
        headers,
        ...(payload === undefined ? {} : { body: payload }),
      }),
      bindings,
    );
    const text = await response.text();
    return {
      status: response.status,
      text,
      headers: response.headers,
      body: (text.startsWith("{") ? JSON.parse(text) : {}) as Record<
        string,
        unknown
      >,
    };
  }
  const provision = async (project: string) => {
    const reply = await send(`/p/${project}/provision`, {
      json: {},
      headers: admin,
    });
    expect(reply.status).toBe(200);
  };
  const mintAdmin = async (project: string, device: string) => {
    const reply = await send(`/p/${project}/devices`, {
      json: { device, session: `${device}:session`, ttlMs: 604_800_000 },
      headers: admin,
    });
    expect(reply.status).toBe(200);
    return (reply.body.value as Record<string, unknown>).token as string;
  };
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  const holder = (project: string, token: string) =>
    send(`/p/${project}/holder?subject=work-1`, { headers: bearer(token) });
  const admitMember = async (project: string) => {
    const invite = await directoryPort.mintInvite(project, "tester");
    await directoryPort.redeemInvite(invite.secret, {
      issuer: ISSUER,
      subject: MEMBER,
    });
  };
  const outcomeOf = (reply: Reply): string =>
    /<code class="result">([^<]+)<\/code>/.exec(reply.text)?.[1] ?? "";
  const loginFlow = async (
    project: string,
    proof: "owner" | "member",
    action: "approve" | "deny" = "approve",
  ) => {
    const started = await send(`/p/${project}/loginstart`, {
      json: { device: "laptop-1", session: "codex:s1" },
    });
    expect(started.status).toBe(200);
    const startBody = started.body;
    const page = await send(
      `/p/${project}/device?code=${String(startBody.user_code)}`,
    );
    expect(page.status).toBe(200);
    const csrf =
      /__Host-forge_device=([^;]+)/.exec(
        page.headers.get("set-cookie") ?? "",
      )?.[1] ?? "";
    const jar = `${COOKIE}=${csrf}`;
    const preview = await send(`/p/${project}/device`, {
      form: { csrf, code: String(startBody.user_code) },
      headers: { Cookie: jar },
    });
    expect(preview.status).toBe(200);
    const tickets = [
      ...preview.text.matchAll(/name="ticket" value="([^"]+)"/g),
    ].map((match) => match[1]!);
    const challengeValue =
      /name="challenge" value="([^"]+)"/.exec(preview.text)?.[1] ?? "";
    const chosen = await send(`/p/${project}/device/${action}`, {
      form: {
        csrf,
        ticket: action === "approve" ? tickets[0]! : tickets[1]!,
        challenge: challengeValue,
        ...(action === "approve" ? { confirm: "yes" } : {}),
      },
      headers: { Cookie: jar },
    });
    expect(chosen.status).toBe(302);
    const state = new URL(chosen.headers.get("location")!).searchParams.get(
      "state",
    )!;
    const bind = (chosen.headers.get("set-cookie") ?? "").split(";")[0]!;
    const callback = await send(
      `/callback?state=${encodeURIComponent(state)}&code=auth&proof=${proof}`,
      { headers: { Cookie: bind } },
    );
    return { started: startBody, page, preview, callback, state };
  };
  const poll = async (project: string, deviceCode: string) => {
    const reply = await send(`/p/${project}/loginpoll`, {
      json: { device_code: deviceCode },
    });
    const credential =
      typeof reply.body.credential === "string"
        ? (JSON.parse(reply.body.credential) as Record<string, unknown>)
        : undefined;
    return { reply, credential };
  };
  const projectWithoutDirectory = (name: string): Project => {
    const context = {
      storage: storages[name]!,
      testV3: true,
      id: { toString: () => name },
      sockets: {
        accept: () => {},
        open: () => [],
        autoResponse: () => {},
      },
      socketPair: () => {
        throw new Error("no socket pair in this fixture");
      },
      socketResponse: () => new Response(null, { status: 101 }),
    } as unknown as DurableState;
    return new Project(context, { ...vars, PROJECTS: bindings.PROJECTS }, {});
  };
  return {
    send,
    provision,
    mintAdmin,
    bearer,
    holder,
    admitMember,
    directoryPort,
    loginFlow,
    poll,
    outcomeOf,
    reached,
    advance: (ms: number) => {
      t += ms;
    },
    projects,
    projectWithoutDirectory,
    failNextApproverRead: () => {
      directoryState.failApprover = true;
    },
  };
}

test("a non-primary project login completes end to end on its project-scoped device page", async () => {
  const f = fixture();
  await f.provision("alpha");
  await f.provision("beta");
  const flow = await f.loginFlow("beta", "owner");
  expect(flow.started.verification_uri).toBe("/p/beta/device");
  expect(flow.page.text).toContain('action="/p/beta/device"');
  expect(flow.preview.text).toContain('action="/p/beta/device/approve"');
  expect(flow.preview.text).toContain('action="/p/beta/device/deny"');
  expect(flow.state).toMatch(/^forge-device\.beta\.[A-Za-z0-9_-]{43}$/);
  expect([flow.callback.status, f.outcomeOf(flow.callback)]).toEqual([
    200,
    "approved",
  ]);
  const done = await f.poll("beta", String(flow.started.device_code));
  expect(done.reply.status).toBe(200);
  const token = String(done.credential!.token);
  expect((await f.holder("beta", token)).status).toBe(200);
  const foreign = await f.holder("alpha", token);
  expect([foreign.status, foreign.body]).toMatchObject([
    403,
    { ok: false, error: { code: "AUTH_FORBIDDEN" } },
  ]);
}, 30_000);

test("a non-primary project deny form posts to /p/<project>/device/deny and unscoped /device does not see its challenge", async () => {
  const f = fixture();
  await f.provision("alpha");
  await f.provision("beta");
  const denied = await f.loginFlow("beta", "owner", "deny");
  expect(denied.preview.text).toContain('action="/p/beta/device/deny"');
  expect(denied.state).toMatch(/^forge-device\.beta\.[A-Za-z0-9_-]{43}$/);
  expect([denied.callback.status, f.outcomeOf(denied.callback)]).toEqual([
    200,
    "denied",
  ]);
  const polled = await f.poll("beta", String(denied.started.device_code));
  expect([polled.reply.status, polled.reply.body]).toEqual([
    400,
    { ok: false, error: "access_denied" },
  ]);
  const started = await f.send("/p/beta/loginstart", {
    json: { device: "laptop-2", session: "codex:s2" },
  });
  expect(started.status).toBe(200);
  const bootstrapPage = await f.send("/device");
  const csrf =
    /__Host-forge_device=([^;]+)/.exec(
      bootstrapPage.headers.get("set-cookie") ?? "",
    )?.[1] ?? "";
  const unscopedPreview = await f.send("/device", {
    form: { csrf, code: String(started.body.user_code) },
    headers: { Cookie: `${COOKIE}=${csrf}` },
  });
  expect([unscopedPreview.status, f.outcomeOf(unscopedPreview)]).toEqual([
    400,
    "invalid_code",
  ]);
}, 30_000);

test("a member of only beta can sign in to beta and is refused at alpha approval", async () => {
  const f = fixture();
  await f.provision("alpha");
  await f.provision("beta");
  await f.admitMember("beta");
  const betaFlow = await f.loginFlow("beta", "member");
  expect(betaFlow.started.verification_uri).toBe("/p/beta/device");
  expect(f.outcomeOf(betaFlow.callback)).toBe("approved");
  const betaDone = await f.poll("beta", String(betaFlow.started.device_code));
  expect(betaDone.reply.status).toBe(200);
  expect(betaDone.credential?.token).toMatch(/^fct_/);
  const alphaFlow = await f.loginFlow("alpha", "member");
  expect(alphaFlow.started.verification_uri).toBe("/device");
  expect([alphaFlow.callback.status, f.outcomeOf(alphaFlow.callback)]).toEqual([
    403,
    "AUTH_FORBIDDEN",
  ]);
  const alphaDone = await f.poll(
    "alpha",
    String(alphaFlow.started.device_code),
  );
  expect(alphaDone.reply.status).toBe(400);
  expect(alphaDone.credential).toBeUndefined();
}, 30_000);

test("a token minted for one project is refused with 403 on the other on holder, command, state, status and sync", async () => {
  const f = fixture();
  await f.provision("alpha");
  await f.provision("beta");
  const tokens: Record<string, string> = {
    alpha: await f.mintAdmin("alpha", "alpha-device"),
    beta: await f.mintAdmin("beta", "beta-device"),
  };
  expect((await f.holder("alpha", tokens.alpha!)).status).toBe(200);
  expect((await f.holder("beta", tokens.beta!)).status).toBe(200);
  for (const [own, other] of [
    ["alpha", "beta"],
    ["beta", "alpha"],
  ] as const) {
    const token = tokens[own]!;
    const attempts: [string, Promise<Reply>][] = [
      ["holder", f.holder(other, token)],
      [
        "command",
        f.send(`/p/${other}/command`, {
          json: {},
          headers: f.bearer(token),
        }),
      ],
      [
        "state",
        f.send(`/p/${other}/state/read`, {
          json: {},
          headers: f.bearer(token),
        }),
      ],
      ["status", f.send(`/p/${other}/status`, { headers: f.bearer(token) })],
      [
        "sync",
        f.send(`/p/${other}/sync`, {
          headers: { ...f.bearer(token), upgrade: "websocket" },
        }),
      ],
    ];
    for (const [route, reply] of attempts) {
      const answered = await reply;
      expect([own, other, route, answered.status]).toEqual([
        own,
        other,
        route,
        403,
      ]);
      expect(answered.text).toContain("AUTH_FORBIDDEN");
    }
  }
}, 30_000);

test("a member whose membership is removed is refused after the 60 second cache window", async () => {
  const f = fixture();
  await f.provision("beta");
  await f.admitMember("beta");
  const flow = await f.loginFlow("beta", "member");
  expect(f.outcomeOf(flow.callback)).toBe("approved");
  const done = await f.poll("beta", String(flow.started.device_code));
  const token = String(done.credential!.token);
  expect((await f.holder("beta", token)).status).toBe(200);
  await f.directoryPort.revokeMember("beta", ISSUER, MEMBER);
  expect((await f.holder("beta", token)).status).toBe(200);
  f.advance(61_000);
  const refused = await f.holder("beta", token);
  expect([refused.status, refused.body]).toMatchObject([
    403,
    { ok: false, error: { code: "AUTH_FORBIDDEN" } },
  ]);
  const adminToken = await f.mintAdmin("beta", "operator-device");
  expect((await f.holder("beta", adminToken)).status).toBe(200);
}, 30_000);

test("a member token gets 403 when no directory is available to re-check it", async () => {
  const f = fixture();
  await f.provision("beta");
  await f.admitMember("beta");
  const flow = await f.loginFlow("beta", "member");
  const done = await f.poll("beta", String(flow.started.device_code));
  const token = String(done.credential!.token);
  expect((await f.holder("beta", token)).status).toBe(200);
  const bare = f.projectWithoutDirectory("beta");
  const refused = await bare.fetch(
    new Request(`${ORIGIN}/p/beta/holder?subject=work-1`, {
      headers: f.bearer(token),
    }),
  );
  const refusedBody = (await refused.json()) as Record<string, unknown>;
  expect([refused.status, refusedBody]).toMatchObject([
    403,
    { ok: false, error: { code: "AUTH_FORBIDDEN" } },
  ]);
}, 30_000);

test("a directory error answering the re-check is a 503 and is not cached", async () => {
  const f = fixture();
  await f.provision("beta");
  await f.admitMember("beta");
  const flow = await f.loginFlow("beta", "member");
  const done = await f.poll("beta", String(flow.started.device_code));
  const token = String(done.credential!.token);
  f.failNextApproverRead();
  const refused = await f.holder("beta", token);
  expect([refused.status, refused.body]).toMatchObject([
    503,
    { ok: false, error: { code: "UNAVAILABLE", retry: "safe" } },
  ]);
  expect((await f.holder("beta", token)).status).toBe(200);
}, 30_000);

test("forged owner headers are stripped at the edge and never substitute for a token", async () => {
  const f = fixture();
  await f.provision("beta");
  const token = await f.mintAdmin("beta", "beta-device");
  const forged = {
    ...f.bearer(token),
    "X-Forge-Owner": "oauth-owner:forged",
    "X-Forge-Owner-Expires": "9999999999999",
  };
  expect((await f.holder("beta", token)).status).toBe(200);
  const withHeaders = await f.send("/p/beta/holder?subject=work-1", {
    headers: forged,
  });
  expect(withHeaders.status).toBe(200);
  const withoutToken = await f.send("/p/beta/holder?subject=work-1", {
    headers: {
      "X-Forge-Owner": "oauth-owner:forged",
      "X-Forge-Owner-Expires": "9999999999999",
    },
  });
  expect([withoutToken.status, withoutToken.body]).toMatchObject([
    401,
    { ok: false, error: { code: "AUTH_REQUIRED" } },
  ]);
  const command = await f.send("/p/beta/command", {
    json: {},
    headers: forged,
  });
  expect(command.status).toBe(403);
}, 30_000);

test("the project object itself refuses a path naming another project", async () => {
  const f = fixture();
  await f.provision("alpha");
  await f.provision("beta");
  const alphaToken = await f.mintAdmin("alpha", "alpha-device");
  const betaToken = await f.mintAdmin("beta", "beta-device");
  const direct = async (project: Project, path: string, token: string) => {
    const response = await project.fetch(
      new Request(`${ORIGIN}${path}`, { headers: f.bearer(token) }),
    );
    return { status: response.status, text: await response.text() };
  };
  const mismatch = await direct(
    f.projects.beta!,
    "/p/alpha/holder?subject=work-1",
    betaToken,
  );
  expect(mismatch.status).toBe(403);
  expect(mismatch.text).toContain("AUTH_FORBIDDEN");
  expect(
    (
      await direct(
        f.projects.alpha!,
        "/p/alpha/holder?subject=work-1",
        alphaToken,
      )
    ).status,
  ).toBe(200);
}, 30_000);

test("the owner forward only reaches admitted projects and an unlisted device page never allocates an object", async () => {
  const f = fixture();
  const calls: string[] = [];
  const auth = {
    authorize: () =>
      Promise.resolve({
        principal: {
          kind: "person",
          identity: {
            issuer: ISSUER,
            subject: OWNER,
            audience: "client",
            expiresAt: start + 3_600_000,
            authenticatedAt: start - 1_000,
          },
        },
        decision: { allowed: true },
      }),
  };
  const forward = (_request: Request, project: string) => {
    calls.push(project);
    return Promise.resolve(Response.json({ ok: true, value: { project } }));
  };
  const worker = createWorker(auth as never, forward, false);
  const env = {
    ...vars,
    PROJECTS: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: () => Promise.resolve(new Response("{}", { status: 200 })),
      }),
    },
  } as never;
  const headers = { authorization: "Bearer opaque-oauth-token" };
  const refused = await worker.fetch(
    new Request(`${ORIGIN}/p/gamma/widgety`, { headers }),
    env,
  );
  expect(refused.status).toBe(403);
  const admitted = await worker.fetch(
    new Request(`${ORIGIN}/p/beta/widgety`, { headers }),
    env,
  );
  expect(admitted.status).toBe(200);
  expect(calls).toEqual(["beta"]);
  const device = await f.send("/p/gamma/device", {});
  expect(device.status).toBe(403);
  expect(f.reached).not.toContain("gamma");
}, 30_000);
