import { timingSafeEqual } from "node:crypto";
import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Directory } from "../../cloud/src/adapters/workers-oauth/directory.ts";
import {
  durableDirectory,
  type DirectoryPort,
} from "../../cloud/src/auth/directory.ts";
import {
  importLoginKey,
  MINT_HEADER,
  mintAssertion,
} from "../../cloud/src/auth/project-login.ts";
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

function fixture(extra: readonly string[] = []) {
  let t = start;
  const env = {
    ...vars,
    FORGE_V3_PROJECTS: ["alpha", "beta", ...extra].join(","),
  };
  const faults = {
    mint: new Set<string>(),
    dark: new Set<string>(),
    revoke: new Set<string>(),
    hang: new Map<string, "before" | "after">(),
    member: new Set<string>(),
  };
  spyOn(Date, "now").mockImplementation(() => t);
  const directoryStore = browserStorage(new Database(":memory:"));
  const directoryObject = new Directory({ storage: directoryStore.storage });
  const directoryState = { failApprover: false };
  const directoryStub = {
    fetch: (request: Request) => {
      const asked = new URL(request.url);
      if (
        asked.pathname === "/member" &&
        faults.member.has(asked.searchParams.get("project") ?? "")
      )
        return Promise.reject(new Error("directory unavailable"));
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
    ...env,
    DIRECTORY: directoryNamespace,
    PROJECTS: {
      idFromName: (name: string) => name,
      get: (id: unknown) => {
        reached.push(String(id));
        const found = projects[String(id)];
        if (found === undefined)
          return {
            fetch: () => Promise.resolve(new Response("{}", { status: 404 })),
          };
        return {
          fetch: async (request: Request) => {
            const route = new URL(request.url).pathname.split("/")[3];
            const mode =
              route === "loginmint" ? faults.hang.get(String(id)) : undefined;
            if (mode !== undefined) {
              faults.hang.delete(String(id));
              const never = new Promise<Response>(() => {});
              return mode === "after"
                ? found.fetch(request).then(() => never)
                : never;
            }
            const recovering =
              route === "loginmint" &&
              (await request.clone().text()).includes('"recover"');
            const injected =
              (route === "loginmint" &&
                (faults.dark.has(String(id)) ||
                  (faults.mint.has(String(id)) && !recovering))) ||
              (route === "revoke" && faults.revoke.has(String(id)));
            return injected
              ? Promise.reject(new Error("injected failure"))
              : found.fetch(request);
          },
        };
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
  for (const name of extra) makeProject(name);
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
    const invite = await directoryPort.mintInvite(project, "member");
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
    fanout = false,
  ) => {
    const started = await send(`/p/${project}/loginstart`, {
      json: {
        device: "laptop-1",
        session: "codex:s1",
        ...(fanout ? { fanout: true } : {}),
      },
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
  const devices = async (project: string) =>
    (
      (await send(`/p/${project}/devices`, { headers: admin })).body.value as {
        tokens: { revokedAt: number | null }[];
      }
    ).tokens;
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
    faults,
    devices,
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
    401,
    { ok: false, error: { code: "AUTH_INVALID" } },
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

test("a token minted for one project is refused with 401 on the other on holder, command, state, status and sync", async () => {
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
        401,
      ]);
      expect(answered.text).toContain("AUTH_INVALID");
    }
  }
}, 30_000);

test("a wrong or foreign token contacts no project other than the one addressed", async () => {
  const f = fixture(["gamma"]);
  for (const name of ["alpha", "beta", "gamma"]) await f.provision(name);
  const alphaToken = await f.mintAdmin("alpha", "alpha-device");
  const unknownToken = `fct_${"0".repeat(16)}.${"A".repeat(43)}`;
  for (const [label, token] of [
    ["foreign", alphaToken],
    ["unknown", unknownToken],
  ] as const) {
    const routes: [string, string[], () => Promise<Reply>][] = [
      ["holder", ["beta"], () => f.holder("beta", token)],
      [
        "command",
        ["beta"],
        () => f.send("/p/beta/command", { json: {}, headers: f.bearer(token) }),
      ],
      [
        "state",
        ["beta"],
        () =>
          f.send("/p/beta/state/read", {
            json: {},
            headers: f.bearer(token),
          }),
      ],
      [
        "sync",
        ["beta"],
        () =>
          f.send("/p/beta/sync", {
            headers: { ...f.bearer(token), upgrade: "websocket" },
          }),
      ],
      [
        "status",
        [],
        () => f.send("/p/beta/status", { headers: f.bearer(token) }),
      ],
    ];
    for (const [route, expectedReached, call] of routes) {
      f.reached.length = 0;
      const answered = await call();
      expect([label, route, answered.status]).toEqual([label, route, 401]);
      expect(answered.text).toContain("AUTH_INVALID");
      expect([label, route, f.reached]).toEqual([
        label,
        route,
        expectedReached,
      ]);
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

interface Grant {
  project: string;
  id: string;
  token: string;
}
const grantsOf = (credential: Record<string, unknown> | undefined): Grant[] =>
  (credential?.projects ?? []) as Grant[];
const fanoutLogin = async (
  f: ReturnType<typeof fixture>,
  proof: "owner" | "member",
) => {
  const flow = await f.loginFlow("alpha", proof, "approve", true);
  expect(f.outcomeOf(flow.callback)).toBe("approved");
  return f.poll("alpha", String(flow.started.device_code));
};
const claim = (project: string) => [
  "mint",
  project,
  "laptop-1",
  "codex:s1",
  ISSUER,
  OWNER,
  "",
];
const mintBody = (change: Record<string, unknown> = {}) => ({
  device: "laptop-1",
  session: "codex:s1",
  issuer: ISSUER,
  subject: OWNER,
  ...change,
});
const mintRequest = (
  project: string,
  body: Record<string, unknown>,
  assertion: string,
) =>
  new Request(`https://project.internal/p/${project}/loginmint`, {
    method: "POST",
    headers: { "Content-Type": "application/json", [MINT_HEADER]: assertion },
    body: JSON.stringify(body),
  });

test("one approval on the bootstrap project mints a working token in every project the owner may use", async () => {
  const f = fixture(["gamma"]);
  for (const name of ["alpha", "beta", "gamma"]) await f.provision(name);
  const done = await fanoutLogin(f, "owner");
  expect(done.reply.status).toBe(200);
  const grants = grantsOf(done.credential);
  expect(grants.map((grant) => grant.project)).toEqual(["beta", "gamma"]);
  const own = String(done.credential!.token);
  expect((await f.holder("alpha", own)).status).toBe(200);
  for (const grant of grants)
    expect((await f.holder(grant.project, grant.token)).status).toBe(200);
  const crossed = await f.holder("beta", own);
  expect([crossed.status, crossed.body]).toMatchObject([
    401,
    { ok: false, error: { code: "AUTH_INVALID" } },
  ]);
  expect((await f.holder("gamma", grants[0]!.token)).status).toBe(401);
}, 30_000);

test("a login that did not ask for fan-out mints only the project it signed in to", async () => {
  const f = fixture(["gamma"]);
  for (const name of ["alpha", "beta", "gamma"]) await f.provision(name);
  const flow = await f.loginFlow("alpha", "owner");
  const done = await f.poll("alpha", String(flow.started.device_code));
  expect(done.credential).not.toHaveProperty("projects");
  expect(await f.devices("beta")).toHaveLength(0);
  expect(await f.devices("gamma")).toHaveLength(0);
}, 30_000);

test("a member gets a token only in the projects whose directory lists them", async () => {
  const f = fixture(["gamma"]);
  for (const name of ["alpha", "beta", "gamma"]) await f.provision(name);
  await f.admitMember("alpha");
  await f.admitMember("beta");
  const done = await fanoutLogin(f, "member");
  expect(done.reply.status).toBe(200);
  const grants = grantsOf(done.credential);
  expect(grants.map((grant) => grant.project)).toEqual(["beta"]);
  expect((await f.holder("beta", grants[0]!.token)).status).toBe(200);
  expect(await f.devices("gamma")).toHaveLength(0);
}, 30_000);

test("a mint failure at the second sibling revokes the first and the bootstrap token and returns no credential", async () => {
  const f = fixture(["gamma"]);
  for (const name of ["alpha", "beta", "gamma"]) await f.provision(name);
  f.faults.mint.add("gamma");
  const done = await fanoutLogin(f, "owner");
  expect(done.reply.status).toBe(500);
  expect(done.reply.body).toEqual({
    ok: false,
    error: "issuance_failed",
    projects: [
      { project: "alpha", status: "revoked" },
      { project: "beta", status: "revoked" },
      { project: "gamma", status: "failed" },
    ],
  });
  expect(done.reply.text).not.toContain("fct_");
  for (const name of ["alpha", "beta"]) {
    const rows = await f.devices(name);
    expect(rows).toHaveLength(1);
    expect(rows.every((row) => row.revokedAt !== null)).toBe(true);
  }
  expect(await f.devices("gamma")).toHaveLength(0);
}, 30_000);

test("a sibling whose revocation also fails is reported revoke_failed, never as revoked", async () => {
  const f = fixture(["gamma"]);
  for (const name of ["alpha", "beta", "gamma"]) await f.provision(name);
  f.faults.mint.add("gamma");
  f.faults.revoke.add("beta");
  const done = await fanoutLogin(f, "owner");
  expect(done.reply.body.projects).toEqual([
    { project: "alpha", status: "revoked" },
    { project: "beta", status: "revoke_failed" },
    { project: "gamma", status: "failed" },
  ]);
}, 30_000);

test("an internal mint header sent by a client is stripped at the edge and mints nothing", async () => {
  const f = fixture();
  await f.provision("alpha");
  await f.provision("beta");
  const key = await importLoginKey(vars.DEVICE_LOGIN_HMAC_KEY!);
  const assertion = await mintAssertion(
    key,
    claim("beta"),
    Date.now() + 10_000,
  );
  const forged = await f.send("/p/beta/loginmint", {
    json: mintBody(),
    headers: { [MINT_HEADER]: assertion },
  });
  expect(forged.status).toBe(403);
  expect(await f.devices("beta")).toHaveLength(0);
  const honoured = await f.projects.beta!.fetch(
    mintRequest("beta", mintBody(), assertion),
  );
  expect(honoured.status).toBe(200);
  expect(await f.devices("beta")).toHaveLength(1);
}, 30_000);

test("an assertion for another project, device or identity, an expired one and an over-long one are refused", async () => {
  const f = fixture(["gamma"]);
  for (const name of ["alpha", "beta", "gamma"]) await f.provision(name);
  const key = await importLoginKey(vars.DEVICE_LOGIN_HMAC_KEY!);
  const now = Date.now();
  const forBeta = await mintAssertion(key, claim("beta"), now + 10_000);
  const refusals: [string, Promise<Response>][] = [
    [
      "another project",
      f.projects.gamma!.fetch(mintRequest("gamma", mintBody(), forBeta)),
    ],
    [
      "another device",
      f.projects.beta!.fetch(
        mintRequest("beta", mintBody({ device: "laptop-2" }), forBeta),
      ),
    ],
    [
      "another identity",
      f.projects.beta!.fetch(
        mintRequest("beta", mintBody({ subject: MEMBER }), forBeta),
      ),
    ],
    [
      "expired",
      f.projects.beta!.fetch(
        mintRequest(
          "beta",
          mintBody(),
          await mintAssertion(key, claim("beta"), now),
        ),
      ),
    ],
    [
      "over-long",
      f.projects.beta!.fetch(
        mintRequest(
          "beta",
          mintBody(),
          await mintAssertion(key, claim("beta"), now + 3_600_000),
        ),
      ),
    ],
    [
      "missing",
      f.projects.beta!.fetch(
        new Request("https://project.internal/p/beta/loginmint", {
          method: "POST",
          body: JSON.stringify(mintBody()),
        }),
      ),
    ],
  ];
  for (const [name, pending] of refusals)
    expect([name, (await pending).status]).toEqual([name, 403]);
  for (const name of ["beta", "gamma"])
    expect(await f.devices(name)).toHaveLength(0);
}, 30_000);

test("a sibling that commits its mint and then never answers is recovered and revoked", async () => {
  const f = fixture(["gamma"]);
  for (const name of ["alpha", "beta", "gamma"]) await f.provision(name);
  f.faults.hang.set("gamma", "after");
  const done = await fanoutLogin(f, "owner");
  expect(done.reply.status).toBe(500);
  expect(done.reply.body.projects).toEqual([
    { project: "alpha", status: "revoked" },
    { project: "beta", status: "revoked" },
    { project: "gamma", status: "revoked" },
  ]);
  for (const name of ["alpha", "beta", "gamma"]) {
    const rows = await f.devices(name);
    expect(rows).toHaveLength(1);
    expect(rows.every((row) => row.revokedAt !== null)).toBe(true);
  }
}, 30_000);

test("a sibling that never answers before committing is reported failed and leaves no live token", async () => {
  const f = fixture(["gamma"]);
  for (const name of ["alpha", "beta", "gamma"]) await f.provision(name);
  f.faults.hang.set("gamma", "before");
  const done = await fanoutLogin(f, "owner");
  expect(done.reply.body.projects).toEqual([
    { project: "alpha", status: "revoked" },
    { project: "beta", status: "revoked" },
    { project: "gamma", status: "failed" },
  ]);
  expect(await f.devices("gamma")).toHaveLength(0);
}, 30_000);

test("an assertion expiring inside the clock-skew allowance is honoured once and a replay or a later expiry is refused", async () => {
  const f = fixture();
  await f.provision("alpha");
  await f.provision("beta");
  const key = await importLoginKey(vars.DEVICE_LOGIN_HMAC_KEY!);
  const inside = await mintAssertion(key, claim("beta"), Date.now() + 34_000);
  const once = mintRequest("beta", mintBody(), inside);
  expect((await f.projects.beta!.fetch(once)).status).toBe(200);
  const replay = await f.projects.beta!.fetch(
    mintRequest("beta", mintBody(), inside),
  );
  expect(replay.status).toBe(403);
  const late = await mintAssertion(key, claim("beta"), Date.now() + 36_000);
  expect(
    (await f.projects.beta!.fetch(mintRequest("beta", mintBody(), late)))
      .status,
  ).toBe(403);
  expect(await f.devices("beta")).toHaveLength(1);
}, 30_000);

test("a fan-out login on a cloud with more projects than one device can hold is refused before any mint", async () => {
  const names = Array.from({ length: 63 }, (_, at) => `extra-${at}`);
  const f = fixture(names);
  await f.provision("alpha");
  const json = { device: "laptop-1", session: "codex:s1" };
  const refused = await f.send("/p/alpha/loginstart", {
    json: { ...json, fanout: true },
  });
  expect(refused.status).toBe(400);
  expect((await f.send("/p/alpha/loginstart", { json })).status).toBe(200);
  expect(f.reached.filter((name) => name.startsWith("extra-"))).toEqual([]);
}, 30_000);

test("a sibling whose directory cannot be read is reported skipped instead of dropped", async () => {
  const f = fixture(["gamma"]);
  for (const name of ["alpha", "beta", "gamma"]) await f.provision(name);
  await f.admitMember("alpha");
  await f.admitMember("beta");
  f.faults.member.add("gamma");
  const done = await fanoutLogin(f, "member");
  expect(done.reply.status).toBe(200);
  expect(grantsOf(done.credential).map((grant) => grant.project)).toEqual([
    "beta",
  ]);
  expect(done.credential?.skipped).toEqual(["gamma"]);
  expect(await f.devices("gamma")).toHaveLength(0);
}, 30_000);

test("a sibling whose mint and recovery both fail is reported revoke_failed because it may still hold a token", async () => {
  const f = fixture(["gamma"]);
  for (const name of ["alpha", "beta", "gamma"]) await f.provision(name);
  f.faults.dark.add("gamma");
  const done = await fanoutLogin(f, "owner");
  expect(done.reply.status).toBe(500);
  expect(done.reply.body.projects).toEqual([
    { project: "alpha", status: "revoked" },
    { project: "beta", status: "revoked" },
    { project: "gamma", status: "revoke_failed" },
  ]);
}, 30_000);
