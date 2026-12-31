import {
  checkPin,
  deviceKeys,
  verifyLogin,
} from "../../src/assembly/login-enrollment.ts";
import { canonicalBinding } from "../../src/contract/scope-binding.ts";
import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { windowsPrivateFiles } from "../../src/adapters/process/windows-acl.ts";
import { privateFileGuard } from "../../src/adapters/store-sqlite/private-files.ts";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  createCloudLogin,
  wireDeviceId,
  type CloudLoginDeps,
} from "../../src/assembly/cloud-login.ts";
import {
  validateOrigin,
  validateStoredOrigin,
} from "../../src/adapters/http/origin.ts";
import {
  CREDENTIAL_FILE,
  credentialStore,
  HOST_PIN_FILE,
  openCloudFiles,
  PROJECT_CREDENTIAL_FILE,
} from "../../src/assembly/cloud-profile.ts";
import {
  resolveCredential,
  resolveProjectCredential,
} from "../../src/assembly/cloud-credential.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { MAX_FANOUT_PROJECTS } from "../../src/contract/fanout.ts";
import type { ResultEnvelope } from "../../src/generated/types.ts";
import type { DesktopLauncher } from "../../src/ports/process.ts";
import type { ForgeHandleStore } from "../../src/ports/secret-provider.ts";
import { exitCode } from "../../src/surface/result.ts";
import {
  approved,
  bindingFor,
  clock,
  credentialJson,
  DAY,
  DEVICE_CODE,
  entry,
  json,
  network,
  ORIGIN,
  OTHER_ORIGIN,
  OTHER_PROJECT_ID,
  pending,
  PROJECT,
  PROJECT_ID,
  refusal,
  sandbox,
  SECRET,
  startBody,
  tokenFor,
  USER_CODE,
  type Sandbox,
  type Step,
} from "./cloud-fixture.ts";

setDefaultTimeout(30_000);

const INPUT = { origin: ORIGIN, project: PROJECT };
const PENDING_PREFIX = "forge-login-pending ";

interface Rig {
  readonly secrets: Map<string, string>;
  readonly sb: Sandbox;
  readonly clk: ReturnType<typeof clock>;
  readonly lines: string[];
  readonly handles: ForgeHandleStore;
}
function rig(options: { manifest?: boolean } = {}): Rig {
  const values = new Map<string, string>();
  const handles: ForgeHandleStore = {
    backend: "memory",
    get: (name) => Promise.resolve(values.get(name)),
    set: (name, value) => {
      values.set(name, value);
      return Promise.resolve(true);
    },
    delete: (name) => {
      values.delete(name);
      return Promise.resolve(true);
    },
  };
  return {
    secrets: values,
    sb: sandbox(options),
    clk: clock(),
    lines: [],
    handles,
  };
}

/** Runs the login service the block calls and reports it as the envelope the runtime would build. */
async function login(
  r: Rig,
  steps: Step[],
  more: Partial<CloudLoginDeps> = {},
  input: unknown = INPUT,
) {
  const net = network(...steps);
  const service = createCloudLogin({
    root: r.sb.root,
    home: r.sb.home,
    deviceRoot: r.sb.deviceRoot,
    env: { FORGE_DEVICE_ID: "dev-1", FORGE_NO_BROWSER: "1" },
    signal: new AbortController().signal,
    fetch: net.fetch,
    now: r.clk.now,
    wait: (ms, signal) => r.clk.wait(ms, signal),
    progress: (line) => r.lines.push(line),
    ...(more.process ? {} : { handles: r.handles }),
    ...more,
  });
  let envelope: ResultEnvelope;
  try {
    envelope = {
      ok: true,
      op: "cloud.login",
      status: "OK",
      result: await service.login(input),
      warnings: [],
    };
  } catch (error) {
    if (!(error instanceof ForgeFailure)) throw error;
    envelope = {
      ok: false,
      op: "cloud.login",
      status: "FAIL",
      error: error.error,
      warnings: [],
    };
  }
  return { envelope, net, exit: exitCode(envelope) };
}

/** Every output path of a login stays free of the token, the device code and the poll words. */
function expectNoSecrets(envelope: ResultEnvelope, lines: readonly string[]) {
  const text = JSON.stringify(envelope) + lines.join("\n");
  for (const secret of [
    "fct_",
    SECRET,
    "O".repeat(43),
    DEVICE_CODE,
    "NEWMARK",
    "SERVER-WORDS",
  ])
    expect(text).not.toContain(secret);
}
test.each([
  ["local terminal", true, {}, true],
  [
    "SSH terminal",
    true,
    { SSH_CONNECTION: "192.0.2.1 1234 192.0.2.2 22" },
    true,
  ],
  ["no terminal", false, {}, false],
  ["agent terminal", true, { FORGE_HARNESS: "agent" }, false],
] as const)(
  "Mac sign-in with %s",
  async (_label, tty, env, attended) => {
    const r = rig();
    try {
      const calls: string[] = [];
      const { exit } = await login(r, [() => json(startBody()), goodPoll(r)], {
        platform: "darwin",
        terminal: { stdin: tty, stderr: tty },
        env: { FORGE_DEVICE_ID: "dev-1", FORGE_NO_BROWSER: "1", ...env },
        process: {
          capability: "forge.process/v1",
          resolve: () => ({
            kind: "unavailable",
            reason: "missing",
            remedy: "install",
          }),
          run: (_exe, args) => {
            calls.push(args[0]!);
            return Promise.resolve({
              exitCode: 1,
              signal: null,
              stdout: "",
              stderr:
                "security: SecKeychainCopyDefault: A default keychain could not be found.",
              timedOut: false,
              truncated: false,
              durationMs: 1,
            });
          },
        },
      });
      expect(exit).toBe(0);
      expect(calls.includes("default-keychain")).toBe(!attended);
      expect(calls.includes("-i")).toBe(attended);
    } finally {
      r.sb.close();
    }
  },
  30_000,
);

function failure(envelope: ResultEnvelope) {
  if (envelope.ok)
    throw new Error(`expected a failure, got ${JSON.stringify(envelope)}`);
  return envelope.error;
}
const read = (path: string): string | null =>
  existsSync(path) ? readFileSync(path, "utf8") : null;
const snapshot = (sb: Sandbox) => ({
  credentials: read(sb.credentials),
  binding: read(sb.binding),
});

async function seedPrior(r: Rig) {
  const store = credentialStore(openCloudFiles(r.sb.home), {
    wait: () => Promise.resolve(),
  });
  await store.save(entry(r.clk.now()));
  writeFileSync(r.sb.binding, `${JSON.stringify(bindingFor(), null, 2)}\n`);
  return snapshot(r.sb);
}

const goodPoll =
  (r: Rig, change: Record<string, unknown> = {}): Step =>
  () =>
    approved(credentialJson(r.clk.now(), change));

test("a login prints the code and verification URL, saves the credential privately, then binds the project", async () => {
  const r = rig();
  try {
    const challenge = startBody();
    const start = r.clk.now();
    const expiresAt = new Date(
      start + challenge.expires_in * 1_000,
    ).toISOString();
    const { envelope, net, exit } = await login(
      r,
      [() => json(challenge), pending, goodPoll(r)],
      {
        env: {
          FORGE_DEVICE_ID: "dev-1",
          FORGE_NO_BROWSER: "1",
          FORGE_SESSION: "ignored",
        },
      },
    );
    expect(exit).toBe(0);
    expect(envelope).toMatchObject({
      ok: true,
      op: "cloud.login",
      status: "OK",
      result: {
        origin: ORIGIN,
        project: PROJECT,
        device: "dev-1",
        tokenId: "0123456789abcdef",
        expiresAt: new Date(r.clk.now() + 30 * 86_400_000).toISOString(),
      },
    });
    expectNoSecrets(envelope, r.lines);
    const link = `${ORIGIN}/p/${PROJECT}/device?code=${USER_CODE}`;
    const pendingLines = r.lines.filter((line) =>
      line.startsWith(PENDING_PREFIX),
    );
    expect(pendingLines).toHaveLength(1);
    expect(JSON.parse(pendingLines[0]!.slice(PENDING_PREFIX.length))).toEqual({
      url: link,
      code: USER_CODE,
      expiresAt,
      warning: `Warning: ${ORIGIN} does not sign logins. A changed host cannot be detected.`,
    });
    expect(r.lines.slice(0, 4)).toEqual([
      `Warning: ${ORIGIN} does not sign logins. A changed host cannot be detected.`,
      `Open this link on any device where you can sign in as the project owner: ${link}`,
      `Code: ${USER_CODE} (check that the approval page shows this code)`,
      `Waiting for approval. The CLI stops waiting by ${expiresAt}.`,
    ]);
    expect(r.clk.waits).toEqual([5_000, 5_000]);
    expect(net.calls.map((c) => c.url)).toEqual([
      `${ORIGIN}/p/proj/loginstart`,
      `${ORIGIN}/p/proj/loginpoll`,
      `${ORIGIN}/p/proj/loginpoll`,
    ]);
    expect(net.calls[0]?.body).toMatchObject({ device: "dev-1" });
    expect(envelope).not.toHaveProperty("result.session");
    expect(read(r.sb.credentials)?.includes('"session"')).toBe(false);
    expect(net.calls[1]?.body).toEqual({ device_code: DEVICE_CODE });
    for (const call of net.calls)
      expect(
        Object.keys(call.headers).map((name) => name.toLowerCase()),
      ).not.toContain("authorization");
    expect(JSON.parse(read(r.sb.binding) ?? "")).toEqual(bindingFor());
    const saved = await resolveCredential(
      credentialStore(openCloudFiles(r.sb.home), { handles: r.handles }),
      { origin: ORIGIN, identity: PROJECT_ID, project: PROJECT },
      r.clk.now(),
    );
    expect(saved.token).toBe(tokenFor());
  } finally {
    r.sb.close();
  }
}, 30_000);

test("slow_down raises the interval to the server's value, or by five when it names none", async () => {
  const r = rig();
  try {
    const { exit } = await login(r, [
      () => json(startBody()),
      () => refusal("slow_down", 10),
      pending,
      () => refusal("slow_down"),
      goodPoll(r),
    ]);
    expect(exit).toBe(0);
    expect(r.clk.waits).toEqual([5_000, 10_000, 10_000, 15_000]);
  } finally {
    r.sb.close();
  }
}, 30_000);

test("polling stops at the original challenge deadline even if the server keeps answering pending", async () => {
  const r = rig();
  try {
    const start = r.clk.now();
    const { envelope, exit, net } = await login(r, [
      () => json(startBody({ expires_in: 20 })),
      pending,
    ]);
    expect(exit).toBe(1);
    expect(failure(envelope).code).toBe("LOGIN_EXPIRED");
    expect(r.clk.now() - start).toBeLessThanOrEqual(20_000);
    expect(net.calls).toHaveLength(4);
    expect(snapshot(r.sb)).toEqual({ credentials: null, binding: null });
    expectNoSecrets(envelope, r.lines);
  } finally {
    r.sb.close();
  }
}, 30_000);

test("a long slow_down never sleeps past the challenge lifetime", async () => {
  const r = rig();
  try {
    const start = r.clk.now();
    const { envelope, exit, net } = await login(
      r,
      [
        () => json(startBody({ expires_in: 20 })),
        () => refusal("slow_down", 300),
      ],
      {
        now: () => {
          const current = r.clk.now();
          if (current === start) r.clk.advance(1_000);
          return current;
        },
      },
    );
    expect(exit).toBe(1);
    expect(failure(envelope).code).toBe("LOGIN_EXPIRED");
    expect(r.clk.waits).toEqual([5_000, 14_000]);
    expect(r.clk.now() - start).toBe(20_000);
    expect(net.calls).toHaveLength(2);
    const line = r.lines.find((line) => line.startsWith(PENDING_PREFIX));
    expect(line).toBeDefined();
    expect(JSON.parse(line!.slice(PENDING_PREFIX.length))).toHaveProperty(
      "expiresAt",
      new Date(r.clk.now()).toISOString(),
    );
    expect(snapshot(r.sb)).toEqual({ credentials: null, binding: null });
  } finally {
    r.sb.close();
  }
}, 30_000);

test("a credential that arrives after the deadline is refused as expired and saves nothing", async () => {
  const r = rig();
  try {
    const { envelope, exit } = await login(r, [
      () => json(startBody({ expires_in: 20 })),
      () => {
        r.clk.advance(30_000);
        return approved(credentialJson(r.clk.now()));
      },
    ]);
    expect(exit).toBe(1);
    expect(failure(envelope).code).toBe("LOGIN_EXPIRED");
    expect(snapshot(r.sb)).toEqual({ credentials: null, binding: null });
    expectNoSecrets(envelope, r.lines);
  } finally {
    r.sb.close();
  }
}, 30_000);

test("a poll still in flight at the deadline is aborted and reported as expired", async () => {
  const r = rig();
  try {
    const { envelope, exit, net } = await login(
      r,
      [
        () => json(startBody({ expires_in: 2, interval: 1 })),
        ({ init }) =>
          new Promise<Response>((_, reject) => {
            init.signal.addEventListener(
              "abort",
              () => reject(new Error("aborted")),
              { once: true },
            );
          }),
      ],
      {
        // The wait uses up all but 10 ms of the challenge's life.
        wait: () => {
          r.clk.advance(1_990);
          return Promise.resolve();
        },
      },
    );
    expect(exit).toBe(1);
    expect(failure(envelope).code).toBe("LOGIN_EXPIRED");
    expect(net.calls).toHaveLength(2);
    expect(snapshot(r.sb)).toEqual({ credentials: null, binding: null });
  } finally {
    r.sb.close();
  }
}, 30_000);

test("cancelling during the sleep stops the login with nothing saved", async () => {
  const r = rig();
  try {
    const controller = new AbortController();
    const { envelope, exit, net } = await login(
      r,
      [() => json(startBody()), pending],
      {
        signal: controller.signal,
        wait: () => {
          controller.abort();
          return Promise.reject(new Error("aborted"));
        },
      },
    );
    expect(exit).toBe(1);
    expect(failure(envelope).code).toBe("INVOCATION_CANCELLED");
    expect(net.calls).toHaveLength(1);
    expect(snapshot(r.sb)).toEqual({ credentials: null, binding: null });
  } finally {
    r.sb.close();
  }
}, 30_000);

test("cancelling during a poll request stops the login without another request", async () => {
  const r = rig();
  try {
    const controller = new AbortController();
    const { envelope, net } = await login(
      r,
      [
        () => json(startBody()),
        () =>
          new Promise<Response>((_, reject) => {
            controller.abort();
            reject(new Error("aborted"));
          }),
      ],
      { signal: controller.signal },
    );
    expect(failure(envelope).code).toBe("INVOCATION_CANCELLED");
    expect(net.calls).toHaveLength(2);
    expect(snapshot(r.sb)).toEqual({ credentials: null, binding: null });
  } finally {
    r.sb.close();
  }
}, 30_000);

const refusals: [string, string][] = [
  ["access_denied", "LOGIN_DENIED"],
  ["expired_token", "LOGIN_EXPIRED"],
  ["invalid_grant", "LOGIN_REFUSED"],
  ["invalid_user_code", "LOGIN_REFUSED"],
  ["rate_limited", "LOGIN_REFUSED"],
  ["capacity_exceeded", "LOGIN_REFUSED"],
  ["issuance_failed", "LOGIN_REFUSED"],
  ["unavailable", "LOGIN_REFUSED"],
  ["something_new", "LOGIN_REFUSED"],
];
for (const [error, code] of refusals)
  test(`a ${error} refusal at poll is ${code}, exit 1, and keeps the prior credential and binding`, async () => {
    const r = rig();
    try {
      const prior = await seedPrior(r);
      const { envelope, exit, net } = await login(r, [
        () => json(startBody()),
        () => json({ ok: false, error, message: "SERVER-WORDS" }, 400),
      ]);
      expect(exit).toBe(1);
      expect(failure(envelope).code).toBe(code);
      expect(net.calls).toHaveLength(2);
      expect(snapshot(r.sb)).toEqual(prior);
      expectNoSecrets(envelope, r.lines);
    } finally {
      r.sb.close();
    }
  }, 30_000);

test("a refusal at start prints no pending line and never reaches a poll", async () => {
  const r = rig();
  try {
    const { envelope, net } = await login(r, [
      () => json({ ok: false, error: "rate_limited" }, 429),
    ]);
    expect(failure(envelope).code).toBe("LOGIN_REFUSED");
    expect(net.calls).toHaveLength(1);
    expect(r.lines).toEqual([]);
  } finally {
    r.sb.close();
  }
}, 30_000);

test("a redirect from start or poll is unavailable and its Location is never followed", async () => {
  for (const at of ["start", "poll"] as const) {
    const r = rig();
    try {
      const redirect: Step = () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://evil.example.test/steal" },
        });

      const prior = await seedPrior(r);
      const { envelope, exit, net } = await login(
        r,
        at === "start" ? [redirect] : [() => json(startBody()), redirect],
      );
      expect(exit).toBe(1);
      expect(failure(envelope).code).toBe("UNAVAILABLE");
      expect(net.calls).toHaveLength(at === "start" ? 1 : 2);
      expect(net.calls.every((c) => c.url.startsWith(ORIGIN))).toBe(true);
      expect(snapshot(r.sb)).toEqual(prior);
      expect(JSON.stringify(envelope)).not.toContain("evil.example.test");
    } finally {
      r.sb.close();
    }
  }
}, 30_000);

test("binding uses the native session and checks both echoes before replacing an existing login", async () => {
  const r = rig();
  const session = "codex:root%2Fpart+claude-code:thread%20part";
  const env = {
    FORGE_DEVICE_ID: "dev-1",
    CODEX_SESSION_ID: "root/part",
    CLAUDE_CODE_SESSION_ID: "thread part",
  };
  try {
    const prior = JSON.stringify(await seedPrior(r));
    const input = { ...INPUT, bindSession: true };
    for (const wrong of [undefined, "wrong"]) {
      for (const start of [false, true]) {
        const { envelope, net } = await login(
          r,
          [
            () => json({ ...startBody(), session: start ? wrong : session }),
            goodPoll(r, { session: wrong }),
          ],
          { env },
          input,
        );
        expect(failure(envelope).code).toBe("UNAVAILABLE");
        expect(net.calls).toHaveLength(start ? 1 : 2);
        expect(net.calls[0]?.body).toMatchObject({
          device: "dev-1",
          session,
        });
        expect(JSON.stringify(snapshot(r.sb)) === prior).toBe(true);
      }
    }
    const { envelope } = await login(
      r,
      [() => json({ ...startBody(), session }), goodPoll(r, { session })],
      { env },
      input,
    );
    expect(envelope).toMatchObject({ ok: true, result: { session } });
    expect(r.lines.some((line) => line.includes(session))).toBe(true);
    expectNoSecrets(envelope, r.lines);
  } finally {
    r.sb.close();
  }
}, 30_000);

test("binding without a stable session fails before any network call", async () => {
  const r = rig();
  try {
    const { envelope, net } = await login(
      r,
      [],
      {},
      { ...INPUT, bindSession: true },
    );
    expect(failure(envelope)).toMatchObject({
      code: "CONTEXT_MISSING",
      message: expect.stringContaining("FORGE_SESSION") as unknown,
    });
    expect(net.calls).toHaveLength(0);
  } finally {
    r.sb.close();
  }
}, 30_000);

test("a transport failure at poll ends the login: no retry, no new start, nothing changed", async () => {
  const r = rig();
  try {
    const prior = await seedPrior(r);
    const { envelope, exit, net } = await login(r, [
      () => json(startBody()),
      () => {
        throw new Error(`reset while sending ${DEVICE_CODE}`);
      },
    ]);
    expect(exit).toBe(1);
    expect(failure(envelope).code).toBe("UNAVAILABLE");
    expect(net.calls.map((c) => c.url.split("/").pop())).toEqual([
      "loginstart",
      "loginpoll",
    ]);
    expect(snapshot(r.sb)).toEqual(prior);
    expectNoSecrets(envelope, r.lines);
  } finally {
    r.sb.close();
  }
}, 30_000);

const badCredentials: [string, (now: number) => string][] = [
  ["JSON that is malformed", () => "{"],
  [
    "a token that names another id",
    (now) => credentialJson(now, { token: tokenFor("ffffffffffffffff") }),
  ],
  [
    "the wrong device",
    (now) => credentialJson(now, { device: "someone-else" }),
  ],
  [
    "an expiry already past",
    (now) =>
      credentialJson(now, { expiresAt: new Date(now - 1).toISOString() }),
  ],
  [
    "an expiry that is not a date",
    (now) => credentialJson(now, { expiresAt: "soon" }),
  ],
  ["another format", (now) => credentialJson(now, { format: "other" })],
];
for (const [name, build] of badCredentials)
  test(`a poll that returns ${name} is unavailable, keeps the prior state and is not restarted`, async () => {
    const r = rig();
    try {
      const prior = await seedPrior(r);
      const { envelope, exit, net } = await login(r, [
        () => json(startBody()),
        () => approved(build(r.clk.now())),
      ]);
      expect(exit).toBe(1);
      expect(failure(envelope).code).toBe("UNAVAILABLE");
      expect(net.calls).toHaveLength(2);
      expect(snapshot(r.sb)).toEqual(prior);
      expectNoSecrets(envelope, r.lines);
    } finally {
      r.sb.close();
    }
  }, 30_000);

test("a start with a bad user code is unavailable and prints nothing", async () => {
  const r = rig();
  try {
    const { envelope } = await login(r, [
      () => json(startBody({ user_code: "BCDF-GH\u001b[2JK" })),
    ]);
    expect(failure(envelope).code).toBe("UNAVAILABLE");
    expect(r.lines).toEqual([]);
  } finally {
    r.sb.close();
  }
}, 30_000);

test("the binding is written only after the credential is saved: a failed save writes no binding", async () => {
  const r = rig();
  try {
    const { envelope, exit } = await login(
      r,
      [() => json(startBody()), goodPoll(r)],
      {
        security: {
          parent: () => undefined,
          directory() {},
          file(path) {
            if (basename(path) !== "credentials.json") throw new Error("acl");
          },
        },
      },
    );
    expect(exit).toBe(1);
    expect(failure(envelope).code).toBe("ACCOUNT_INTEGRITY");
    expect(snapshot(r.sb)).toEqual({ credentials: null, binding: null });
    expectNoSecrets(envelope, r.lines);
  } finally {
    r.sb.close();
  }
}, 30_000);

test("a readback that fails once restores the prior credential and leaves the binding", async () => {
  const r = rig();
  try {
    const prior = await seedPrior(r);
    let failed = false;
    const { envelope, exit } = await login(
      r,
      [
        () => json(startBody()),
        goodPoll(r, {
          token: tokenFor("0123456789abcdef", "NEWMARK".padEnd(43, "N")),
        }),
      ],
      {
        security: {
          parent: () => undefined,
          directory() {},
          file(path) {
            if (!failed && basename(path) === "credentials.json") {
              const text = readFileSync(path, "utf8");
              if (
                text.includes("NEWMARK") ||
                text.includes("forge-handle/1/cloud-token/0123456789abcdef/")
              ) {
                failed = true;
                throw new Error("acl");
              }
            }
          },
        },
      },
    );
    expect(exit).toBe(1);
    expect(failure(envelope).code).toBe("ACCOUNT_INTEGRITY");
    expect(snapshot(r.sb)).toEqual(prior);
    expectNoSecrets(envelope, r.lines);
  } finally {
    r.sb.close();
  }
}, 30_000);

test("an unsafe credential file is not overwritten by the restore and the binding is left alone", async () => {
  const r = rig();
  try {
    const prior = await seedPrior(r);
    const { envelope, exit } = await login(
      r,
      [
        () => json(startBody()),
        goodPoll(r, {
          token: tokenFor("0123456789abcdef", "NEWMARK".padEnd(43, "N")),
        }),
      ],
      {
        security: {
          parent: () => undefined,
          directory() {},
          file(path) {
            if (basename(path) === "credentials.json") {
              const text = readFileSync(path, "utf8");
              if (
                text.includes("NEWMARK") ||
                text.includes("forge-handle/1/cloud-token/0123456789abcdef/")
              )
                throw new Error("acl");
            }
          },
        },
      },
    );
    expect(exit).toBe(1);
    expect(failure(envelope).code).toBe("ACCOUNT_INTEGRITY");
    // The prior document is kept in the private backup; the unsafe file itself is untouched.
    expect(read(r.sb.binding)).toBe(prior.binding);
    expect(
      read(join(r.sb.home, ".forge", "cloud", "credentials.backup.json")),
    ).toBe(prior.credentials);
    expectNoSecrets(envelope, r.lines);
  } finally {
    r.sb.close();
  }
}, 30_000);

test("a second login for the same key replaces the old entry only once the new one is verified", async () => {
  const r = rig();
  try {
    await seedPrior(r);
    const { exit } = await login(r, [() => json(startBody()), goodPoll(r)]);
    expect(exit).toBe(0);
    const text = read(r.sb.credentials) ?? "";
    expect(text).toContain("0123456789abcdef");
    expect(text).not.toContain("aaaaaaaaaaaaaaaa");
  } finally {
    r.sb.close();
  }
}, 30_000);

test("the file lock is not held while waiting for approval", async () => {
  const r = rig();
  try {
    const { exit } = await login(
      r,
      [() => json(startBody()), pending, goodPoll(r)],
      {
        wait: (ms, signal) => {
          openCloudFiles(r.sb.home).lock().release();
          return r.clk.wait(ms, signal);
        },
      },
    );
    expect(exit).toBe(0);
  } finally {
    r.sb.close();
  }
}, 30_000);

test("a binding edited to another origin than the saved association is refused before any request", async () => {
  const r = rig();
  try {
    await seedPrior(r);
    writeFileSync(
      r.sb.binding,
      `${JSON.stringify(bindingFor({ origin: OTHER_ORIGIN }), null, 2)}\n`,
    );
    const before = snapshot(r.sb);
    const { envelope, exit, net } = await login(
      r,
      [() => json(startBody())],
      {},
      {},
    );
    expect(exit).toBe(4);
    expect(failure(envelope).code).toBe("INPUT_CONFLICT");
    expect(net.calls).toHaveLength(0);
    expect(snapshot(r.sb)).toEqual(before);
    expectNoSecrets(envelope, r.lines);
  } finally {
    r.sb.close();
  }
}, 30_000);

test("explicit flags that differ from the established binding are refused before any request", async () => {
  const r = rig();
  try {
    const prior = await seedPrior(r);
    for (const input of [
      { origin: OTHER_ORIGIN, project: PROJECT },
      { origin: ORIGIN, project: "other" },
    ]) {
      const { envelope, exit, net } = await login(
        r,
        [() => json(startBody())],
        {},
        input,
      );
      expect(exit).toBe(4);
      expect(failure(envelope).code).toBe("INPUT_CONFLICT");
      expect(net.calls).toHaveLength(0);
      expect(snapshot(r.sb)).toEqual(prior);
    }
  } finally {
    r.sb.close();
  }
}, 30_000);

test("two first logins for one project with different origins: one succeeds, the other is refused, and the winner's target still logs in", async () => {
  const r = rig();
  try {
    const steps = (): Step[] => [() => json(startBody()), pending, goodPoll(r)];
    const [a, b] = await Promise.all([
      login(r, steps(), {}, { origin: ORIGIN, project: PROJECT }),
      login(r, steps(), {}, { origin: OTHER_ORIGIN, project: PROJECT }),
    ]);
    const results = [a, b];
    expect(results.map((x) => x.exit).sort()).toEqual([0, 4]);
    const loser = results.find((x) => x.exit === 4)!;
    expect(failure(loser.envelope).code).toBe("INPUT_CONFLICT");
    const winner = results.find((x) => x.exit === 0)!;
    const origin = (winner.envelope as { result: { origin: string } }).result
      .origin;
    expect(JSON.parse(read(r.sb.binding) ?? "")).toEqual(
      bindingFor({ origin }),
    );
    const store = credentialStore(openCloudFiles(r.sb.home));
    expect(store.associations(PROJECT_ID)).toEqual([
      { origin, identity: PROJECT_ID, project: PROJECT },
    ]);
    // A later login with no flags goes to the winning target.
    const later = await login(r, steps(), {}, {});
    expect(later.exit).toBe(0);
    expect(later.net.calls[0]?.url).toBe(`${origin}/p/proj/loginstart`);
  } finally {
    r.sb.close();
  }
}, 30_000);

test("a later login with no flags uses the existing binding", async () => {
  const r = rig();
  try {
    await seedPrior(r);
    const { exit, net } = await login(
      r,
      [() => json(startBody()), goodPoll(r)],
      {},
      {},
    );
    expect(exit).toBe(0);
    expect(net.calls[0]?.url).toBe(`${ORIGIN}/p/proj/loginstart`);
  } finally {
    r.sb.close();
  }
}, 30_000);

test("a missing project identity is a context failure with no request and nothing created", async () => {
  const r = rig({ manifest: false });
  try {
    const { envelope, exit, net } = await login(r, [() => json(startBody())]);
    expect(exit).toBe(6);
    expect(failure(envelope).code).toBe("CONTEXT_MISSING");
    expect(net.calls).toHaveLength(0);
    expect(existsSync(join(r.sb.home, ".forge"))).toBe(false);
    expect(existsSync(r.sb.binding)).toBe(false);
    expect(existsSync(join(r.sb.root, ".forge", "project.json"))).toBe(false);
  } finally {
    r.sb.close();
  }
}, 30_000);

const badInputs: [string, unknown][] = [
  ["no flags on a first login", {}],
  ["only an origin", { origin: ORIGIN }],
  ["an http origin", { origin: "http://forge.example.test", project: PROJECT }],
  [
    "an origin with credentials",
    { origin: "https://u:p@forge.example.test", project: PROJECT },
  ],
  ["an origin with a path", { origin: `${ORIGIN}/x`, project: PROJECT }],
  ["a project outside the route grammar", { origin: ORIGIN, project: "../x" }],
  ["an unknown property", { ...INPUT, token: "fct_x" }],
  ["a number for the origin", { origin: 5, project: PROJECT }],
];
for (const [name, input] of badInputs)
  test(`input with ${name} is refused with exit 6 and no request`, async () => {
    const r = rig();
    try {
      const { envelope, exit, net } = await login(
        r,
        [() => json(startBody())],
        {},
        input,
      );
      expect(exit).toBe(6);
      expect(failure(envelope).code).toBe("INPUT_INVALID");
      expect(net.calls).toHaveLength(0);
      expect(snapshot(r.sb)).toEqual({ credentials: null, binding: null });
      expect(JSON.stringify(envelope)).not.toContain("fct_x");
    } finally {
      r.sb.close();
    }
  }, 30_000);

test("an input refusal is one fixed message that holds no field name, pointer, value or diagnostics", async () => {
  // A credential pasted as a property name, as a value, and inside a wrong-typed field.
  const secretName = `fct_0123456789abcdef.${SECRET}`;
  const secretValue = `fct_fedcba9876543210.${"V".repeat(43)}`;
  const inputs: unknown[] = [
    { [secretName]: secretValue },
    { ...INPUT, [secretName]: "x" },
    { origin: { [secretName]: secretValue }, project: PROJECT },
    { origin: secretValue, project: 5 },
    [secretName],
    secretValue,
  ];
  for (const input of inputs) {
    const r = rig();
    try {
      const { envelope, exit, net } = await login(
        r,
        [() => json(startBody())],
        {},
        input,
      );
      expect(exit).toBe(6);
      const error = failure(envelope);
      expect(error.code).toBe("INPUT_INVALID");
      expect(error.message).toBe(
        "Invalid input for cloud.login: expected optional origin, project, boolean bindSession and acceptHostChange",
      );
      expect(error.observed).toBeUndefined();
      const text = JSON.stringify(envelope) + r.lines.join("\n");
      for (const secret of [secretName, secretValue, SECRET, "fct_"])
        expect(text).not.toContain(secret);
      expect(text).not.toContain("pointer");
      expect(net.calls).toHaveLength(0);
      expect(snapshot(r.sb)).toEqual({ credentials: null, binding: null });
    } finally {
      r.sb.close();
    }
  }
}, 30_000);

test("a device id that fits is sent unchanged and any other is mapped by its SHA-256", () => {
  expect(wireDeviceId("laptop-0123")).toBe("laptop-0123");
  expect(wireDeviceId("a".repeat(128))).toBe("a".repeat(128));
  for (const local of [
    "a".repeat(129),
    "my@laptop",
    "x".repeat(256),
    "-leading",
  ]) {
    const hex = createHash("sha256").update(local).digest("hex");
    expect(wireDeviceId(local)).toBe(`device-${hex}`);
    expect(wireDeviceId(local)).toMatch(/^[A-Za-z0-9][\w.:-]{0,127}$/);
  }
}, 10_000);

test("a long local device id is mapped for the Worker, stored with both ids, and the credential must match the mapped one", async () => {
  const local = "h".repeat(200);
  const wire = wireDeviceId(local);
  const r = rig();
  try {
    const good = await login(
      r,
      [() => json(startBody({ device: wire })), goodPoll(r, { device: wire })],
      { env: { FORGE_DEVICE_ID: local } },
    );
    expect(good.exit).toBe(0);
    expect(good.net.calls[0]?.body).toMatchObject({ device: wire });
    const saved = JSON.parse(read(r.sb.credentials) ?? "{}") as {
      entries: Record<string, { device: string; localDevice: string }>;
    };
    const [saving] = Object.values(saved.entries);
    expect(saving).toMatchObject({ device: wire, localDevice: local });
  } finally {
    r.sb.close();
  }
  const other = rig();
  try {
    const bad = await login(
      other,
      [
        () => json(startBody({ device: wire })),
        goodPoll(other, { device: local }),
      ],
      { env: { FORGE_DEVICE_ID: local } },
    );
    expect(failure(bad.envelope).code).toBe("UNAVAILABLE");
    expect(snapshot(other.sb)).toEqual({ credentials: null, binding: null });
  } finally {
    other.sb.close();
  }
}, 30_000);

test("without FORGE_DEVICE_ID the persistent device id is acquired and used", async () => {
  const r = rig();
  try {
    let wire = "";
    const { exit } = await login(
      r,
      [
        ({ body }) => {
          wire = (body as { device: string }).device;
          return json(startBody({ device: wire }));
        },
        () => approved(credentialJson(r.clk.now(), { device: wire })),
      ],
      { env: {} },
    );
    expect(exit).toBe(0);
    const local = readFileSync(
      join(r.sb.deviceRoot, "device-id"),
      "utf8",
    ).trim();
    expect(wire).toBe(wireDeviceId(local));
  } finally {
    r.sb.close();
  }
}, 30_000);

test("an invalid FORGE_DEVICE_ID is a context failure with no request", async () => {
  const r = rig();
  try {
    const { envelope, exit, net } = await login(r, [() => json(startBody())], {
      env: { FORGE_DEVICE_ID: "has a space" },
    });
    expect(exit).toBe(6);
    expect(failure(envelope).code).toBe("CONTEXT_MISSING");
    expect(net.calls).toHaveLength(0);
  } finally {
    r.sb.close();
  }
}, 30_000);

for (const [platform, env, result, expected] of [
  ["linux", { DISPLAY: ":0" }, "ok", ["xdg-open"]],
  ["linux", { WAYLAND_DISPLAY: "wayland-0" }, "throw", ["xdg-open"]],
  ["linux", { DISPLAY: ":0" }, "missing", []],
  ["linux", {}, "ok", []],
  ["linux", { DISPLAY: ":0", FORGE_NO_BROWSER: "1" }, "ok", []],
  ["darwin", {}, "ok", ["open"]],
  ["win32", {}, "ok", ["rundll32.exe", "url.dll,FileProtocolHandler"]],
] as const) {
  test(`browser opening: ${platform} ${JSON.stringify(env)} ${result}`, async () => {
    const r = rig();
    const calls: string[][] = [];
    let pendingAtLaunch = false;
    const browser: DesktopLauncher = {
      resolve(name) {
        return result === "missing"
          ? { kind: "unavailable", reason: "missing", remedy: "open the link" }
          : { kind: "resolved", path: name };
      },
      launch(executable, args) {
        pendingAtLaunch = r.lines.some((line) =>
          line.startsWith(PENDING_PREFIX),
        );
        calls.push([executable.path, ...args]);
        if (result === "throw") return Promise.reject(new Error("no browser"));
        return Promise.resolve();
      },
    };
    const more = {
      browser,
      platform,
      env: { FORGE_DEVICE_ID: "dev-1", ...env },
    };
    try {
      const out = await login(r, [() => json(startBody()), goodPoll(r)], more);
      const link = `${ORIGIN}/p/${PROJECT}/device?code=${USER_CODE}`;
      expect(out.exit).toBe(0);
      expect(calls).toEqual(expected.length ? [[...expected, link]] : []);
      expect(pendingAtLaunch).toBe(expected.length > 0);
    } finally {
      r.sb.close();
    }
  }, 30_000);
}

for (const [code, retry, message] of [
  [
    "QUOTA_EXHAUSTED",
    "safe",
    "Durable Object daily quota exhausted; retry after 00:00 UTC",
  ],
  ["STORAGE_LIMIT_EXCEEDED", "never", "Project storage limit exceeded"],
] as const) {
  for (const stage of ["start", "poll"] as const) {
    test(`HTTP login ${stage} preserves ${code} with retry guidance`, async () => {
      const r = rig();
      try {
        const answer = () =>
          json(
            { ok: false, error: { code, message: "SERVER-WORDS", retry } },
            503,
          );
        const { envelope } = await login(
          r,
          stage === "start" ? [answer] : [() => json(startBody()), answer],
        );
        expect(failure(envelope)).toEqual({ code, message, retry });
        expectNoSecrets(envelope, r.lines);
      } finally {
        r.sb.close();
      }
    });
  }
}

const siblingGrant = (r: Rig, project: string, id: string, secret: string) => ({
  project,
  id,
  token: tokenFor(id, secret),
  expiresAt: new Date(r.clk.now() + 30 * DAY).toISOString(),
});

const FANOUT_ENV = {
  FORGE_DEVICE_ID: "dev-1",
  FORGE_NO_BROWSER: "1",
  FORGE_CLOUD_FANOUT: "1",
};

test("one approval's sibling tokens are saved by origin and project and the login names them", async () => {
  const r = rig();
  try {
    const projects = [
      siblingGrant(r, "beta", "bbbbbbbbbbbbbbbb", "B".repeat(43)),
      siblingGrant(r, "gamma", "cccccccccccccccc", "C".repeat(43)),
    ];
    const { envelope, net } = await login(
      r,
      [() => json(startBody()), goodPoll(r, { projects })],
      { env: FANOUT_ENV },
    );
    expect(envelope).toMatchObject({ ok: true, result: { project: PROJECT } });
    expect(net.calls[0]?.body).toMatchObject({ device: "dev-1", fanout: true });
    const store = credentialStore(openCloudFiles(r.sb.home), {
      handles: r.handles,
    });
    expect(
      (
        await resolveCredential(
          store,
          { origin: ORIGIN, identity: PROJECT_ID, project: PROJECT },
          r.clk.now(),
        )
      ).token,
    ).toBe(tokenFor());
    for (const grant of projects)
      expect(
        (
          await resolveProjectCredential(
            store,
            { origin: ORIGIN, project: grant.project },
            r.clk.now(),
          )
        ).token,
      ).toBe(grant.token);
    expect(
      store.lookupProject(
        { origin: OTHER_ORIGIN, project: "beta" },
        r.clk.now(),
      ),
    ).toBeUndefined();
    expect(r.lines).toContain("Also signed in to: beta, gamma");
    expectNoSecrets(envelope, r.lines);
  } finally {
    r.sb.close();
  }
}, 30_000);

test("a sibling grant that fails its checks saves no credential and writes no binding", async () => {
  const r = rig();
  try {
    const before = snapshot(r.sb);
    const { envelope } = await login(
      r,
      [
        () => json(startBody()),
        goodPoll(r, {
          projects: [
            siblingGrant(r, PROJECT, "bbbbbbbbbbbbbbbb", "B".repeat(43)),
          ],
        }),
      ],
      { env: FANOUT_ENV },
    );
    expect(failure(envelope).code).toBe("UNAVAILABLE");
    expect(snapshot(r.sb)).toEqual(before);
    expect(
      credentialStore(openCloudFiles(r.sb.home)).lookupProject(
        { origin: ORIGIN, project: PROJECT },
        r.clk.now(),
      ),
    ).toBeUndefined();
    expectNoSecrets(envelope, r.lines);
  } finally {
    r.sb.close();
  }
}, 30_000);

test("a login that did not opt in sends no fanout and never reads sibling grants", async () => {
  const r = rig();
  try {
    const { envelope, net } = await login(r, [
      () => json(startBody()),
      goodPoll(r),
    ]);
    expect(envelope).toMatchObject({ ok: true, result: { project: PROJECT } });
    expect(net.calls[0]?.body).toMatchObject({ device: "dev-1" });
    expect(
      credentialStore(openCloudFiles(r.sb.home)).lookupProject(
        { origin: ORIGIN, project: "beta" },
        r.clk.now(),
      ),
    ).toBeUndefined();
  } finally {
    r.sb.close();
  }
}, 30_000);

test("more sibling grants than the shared fan-out cap saves nothing", async () => {
  const r = rig();
  try {
    const before = snapshot(r.sb);
    const projects = Array.from({ length: MAX_FANOUT_PROJECTS + 1 }, (_, i) =>
      siblingGrant(
        r,
        `extra-${i}`,
        i.toString(16).padStart(16, "0"),
        "E".repeat(43),
      ),
    );
    const { envelope } = await login(
      r,
      [() => json(startBody()), goodPoll(r, { projects })],
      { env: FANOUT_ENV },
    );
    expect(failure(envelope).code).toBe("UNAVAILABLE");
    expect(snapshot(r.sb)).toEqual(before);
  } finally {
    r.sb.close();
  }
}, 30_000);

test("projects the server could not check are named as skipped and get no credential", async () => {
  const r = rig();
  try {
    const { envelope } = await login(
      r,
      [
        () => json(startBody()),
        goodPoll(r, {
          projects: [
            siblingGrant(r, "beta", "bbbbbbbbbbbbbbbb", "B".repeat(43)),
          ],
          skipped: ["gamma"],
        }),
      ],
      { env: FANOUT_ENV },
    );
    expect(envelope).toMatchObject({ ok: true });
    expect(r.lines).toContain(
      "Skipped (membership could not be checked): gamma",
    );
    expect(
      credentialStore(openCloudFiles(r.sb.home)).lookupProject(
        { origin: ORIGIN, project: "gamma" },
        r.clk.now(),
      ),
    ).toBeUndefined();
    expectNoSecrets(envelope, r.lines);
  } finally {
    r.sb.close();
  }
}, 30_000);

test("a sibling save that hits an integrity failure keeps its own repair text and leaves the main credential saved", async () => {
  const r = rig();
  try {
    openCloudFiles(r.sb.home).write(PROJECT_CREDENTIAL_FILE, "{ not json");
    const { envelope } = await login(
      r,
      [
        () => json(startBody()),
        goodPoll(r, {
          projects: [
            siblingGrant(r, "beta", "bbbbbbbbbbbbbbbb", "B".repeat(43)),
          ],
        }),
      ],
      { env: FANOUT_ENV },
    );
    const error = failure(envelope);
    expect(error.code).toBe("ACCOUNT_INTEGRITY");
    expect(error.repair).toContain("Check ~/.forge/cloud");
    expect(
      (
        await resolveCredential(
          credentialStore(openCloudFiles(r.sb.home), {
            handles: r.handles,
          }),
          { origin: ORIGIN, identity: PROJECT_ID, project: PROJECT },
          r.clk.now(),
        )
      ).token,
    ).toBe(tokenFor());
  } finally {
    r.sb.close();
  }
}, 30_000);

test("a login without fan-out removes the sibling credentials an earlier fan-out login saved for the origin", async () => {
  const r = rig();
  try {
    const first = await login(
      r,
      [
        () => json(startBody()),
        goodPoll(r, {
          projects: [
            siblingGrant(r, "beta", "bbbbbbbbbbbbbbbb", "B".repeat(43)),
          ],
        }),
      ],
      { env: FANOUT_ENV },
    );
    expect(first.envelope).toMatchObject({ ok: true });
    const second = await login(r, [() => json(startBody()), goodPoll(r)]);
    expect(second.envelope).toMatchObject({ ok: true });
    expect(
      credentialStore(openCloudFiles(r.sb.home)).lookupProject(
        { origin: ORIGIN, project: "beta" },
        r.clk.now(),
      ),
    ).toBeUndefined();
  } finally {
    r.sb.close();
  }
}, 30_000);

test("verified enrollment pins the issuer and refuses scope changes atomically", async () => {
  const a = rig(),
    b = rig();
  try {
    const make = async () =>
      (await crypto.subtle.generateKey("Ed25519", true, [
        "sign",
        "verify",
      ])) as CryptoKeyPair;
    const issuer = await make();
    const fingerprints = new Set<string>();
    async function run(
      r: Rig,
      change: Record<string, unknown> = {},
      keys = issuer,
      interrupt = false,
    ) {
      let deviceKeyId = "";
      const abort = new AbortController();
      const scope = {
        projectId: "incarnation",
        zoneId: "org",
        assignmentGeneration: 1,
        kid: "first",
      };
      const startScope = {
        ...scope,
        signingPublicKey: (await crypto.subtle.exportKey("jwk", keys.publicKey))
          .x,
      };
      return login(
        r,
        [
          ({ body }) => {
            deviceKeyId = (body as { deviceKeyId: string }).deviceKeyId;
            fingerprints.add(deviceKeyId);
            return json(startBody({ scope: startScope }));
          },
          async () => {
            const now = Math.floor(r.clk.now() / 1000);
            const binding = {
              ...scope,
              issuer: ORIGIN,
              ...INPUT,
              deviceKeyId,
              deviceId: "dev-1",
              credentialId: "0123456789abcdef",
              principalId: "owner",
              iat: now,
              exp: now + 30 * 86400,
              ...(change.corrupt ? {} : change),
            };
            const signature = Array.from(
              new Uint8Array(
                await crypto.subtle.sign(
                  "Ed25519",
                  keys.privateKey,
                  canonicalBinding(binding),
                ),
              ),
            );
            if (change.corrupt) signature.fill(0);
            return approved(
              credentialJson(r.clk.now(), {
                binding: {
                  binding,
                  signature,
                  signingPublicKey: (
                    await crypto.subtle.exportKey("jwk", keys.publicKey)
                  ).x,
                },
              }),
            );
          },
        ],
        {
          signal: abort.signal,
          handles: interrupt
            ? {
                ...r.handles,
                set: async (name, value) => {
                  const saved = await r.handles.set(name, value);
                  abort.abort();
                  return saved;
                },
              }
            : r.handles,
        },
      );
    }
    for (const r of [a, b]) {
      const result = await run(r);
      expect(result.exit).toBe(0);
      expectNoSecrets(result.envelope, r.lines);
      const [, secret] = JSON.parse([...r.secrets.values()][0]!) as [
        string,
        string,
      ];
      const key = createPrivateKey({
        key: Buffer.from(secret, "base64"),
        format: "der",
        type: "pkcs8",
      });
      const raw = Buffer.from(
        createPublicKey(key).export({ format: "jwk" }).x!,
        "base64url",
      );
      expect(
        fingerprints.has(createHash("sha256").update(raw).digest("hex")),
      ).toBe(true);
      expect(
        JSON.stringify([
          result.envelope,
          result.net.calls,
          r.lines,
          snapshot(r.sb),
        ]).includes(secret),
      ).toBe(false);
      expect(read(r.sb.credentials)).toContain("signingPublicKey");
      expect(read(r.sb.binding)).not.toContain("privateKey");
    }
    expect(fingerprints.size).toBe(2);
    const prior = snapshot(a.sb);
    for (const field of [
      "origin",
      "issuer",
      "project",
      "projectId",
      "zoneId",
      "deviceKeyId",
      "deviceId",
      "credentialId",
      "kid",
      "assignmentGeneration",
      "exp",
      "iat",
    ]) {
      const result = await run(a, {
        [field]:
          field === "assignmentGeneration"
            ? 2
            : field === "exp"
              ? 1
              : field === "iat"
                ? Math.floor(a.clk.now() / 1000) + 1000
                : "wrong",
      });
      expect(result.exit).not.toBe(0);
      expectNoSecrets(result.envelope, a.lines);
      expect(snapshot(a.sb)).toEqual(prior);
    }
    expect((await run(a, { corrupt: true })).exit).not.toBe(0);
    const rotated = await run(a, {}, await make());
    expect(failure(rotated.envelope).message).toContain("Signing key changed.");
    expect(
      (await login(a, [() => json(startBody()), goodPoll(a)])).exit,
    ).not.toBe(0);
    const before = [...a.secrets.keys()];
    expect((await run(a, {}, issuer, true)).exit).not.toBe(0);
    expect([...a.secrets.keys()]).toEqual(before);
    const restored = await resolveCredential(
      credentialStore(openCloudFiles(a.sb.home), { handles: a.handles }),
      { ...INPUT, identity: PROJECT_ID },
      a.clk.now(),
    );
    expect(restored.token === tokenFor()).toBe(true);
    expect(snapshot(a.sb)).toEqual(prior);
  } finally {
    a.sb.close();
    b.sb.close();
  }
}, 30000);

async function makeIssuerPair() {
  return (await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
}

async function issuerPublicKey(pair: CryptoKeyPair): Promise<string> {
  return (await crypto.subtle.exportKey("jwk", pair.publicKey)).x!;
}

function keyFingerprint(signingPublicKey: string): string {
  return createHash("sha256")
    .update(Buffer.from(signingPublicKey, "base64url"))
    .digest("hex");
}

async function signedLogin(
  r: Rig,
  pair: CryptoKeyPair,
  options: {
    origin?: string;
    project?: string;
    projectId?: string;
    zoneId?: string;
    assignmentGeneration?: number;
    exp?: number;
    signature?: number[];
    signingPublicKey?: string;
    acceptHostChange?: string | undefined;
    agent?: boolean;
    startSigningPublicKey?: string | undefined;
    browser?: DesktopLauncher | undefined;
    readCode?: CloudLoginDeps["readCode"];
    beforeAnswer?: () => void;
    security?: CloudLoginDeps["security"];
  } = {},
) {
  const origin = options.origin ?? ORIGIN;
  const project = options.project ?? PROJECT;
  let deviceKeyId = "";
  const pub = await issuerPublicKey(pair);
  const scope = {
    projectId: options.projectId ?? "incarnation",
    zoneId: options.zoneId ?? "org",
    assignmentGeneration: options.assignmentGeneration ?? 1,
    kid: "first",
  };
  const startScope = {
    ...scope,
    signingPublicKey: options.startSigningPublicKey ?? pub,
  };
  const input: Record<string, unknown> = { origin, project };
  if (options.acceptHostChange !== undefined)
    input.acceptHostChange = options.acceptHostChange;
  return login(
    r,
    [
      ({ body }) => {
        deviceKeyId = (body as { deviceKeyId: string }).deviceKeyId;
        return json(
          startBody({
            project,
            verification_uri: `/p/${project}/device`,
            scope: startScope,
          }),
        );
      },
      async () => {
        options.beforeAnswer?.();
        const now = Math.floor(r.clk.now() / 1000);
        const credExpiresAt = new Date(
          r.clk.now() + 30 * 86_400_000,
        ).toISOString();
        const binding = {
          ...scope,
          issuer: origin,
          origin,
          project,
          deviceKeyId,
          deviceId: "dev-1",
          credentialId: "0123456789abcdef",
          principalId: "owner",
          iat: now,
          exp: options.exp ?? Math.floor(Date.parse(credExpiresAt) / 1000),
        };
        const sig =
          options.signature ??
          Array.from(
            new Uint8Array(
              await crypto.subtle.sign(
                "Ed25519",
                pair.privateKey,
                canonicalBinding(binding),
              ),
            ),
          );
        const pub = options.signingPublicKey ?? (await issuerPublicKey(pair));
        return approved(
          credentialJson(r.clk.now(), {
            expiresAt: credExpiresAt,
            binding: { binding, signature: sig, signingPublicKey: pub },
          }),
        );
      },
    ],
    {
      ...(options.browser ? { browser: options.browser } : {}),
      ...(options.security ? { security: options.security } : {}),
      terminal: { stdin: true, stderr: true },
      readCode: options.readCode ?? ((_ask, code) => Promise.resolve(code)),
      ...(options.agent
        ? { env: { FORGE_AGENT: "example", FORGE_DEVICE_ID: "dev-1" } }
        : {}),
    },
    input,
  );
}

test("changed host signing key is refused after logout, disconnect, and losing saved credentials", async () => {
  for (const clear of ["logout", "disconnect", "delete"] as const) {
    const r = rig();
    try {
      const first = await makeIssuerPair();
      const second = await makeIssuerPair();
      const oldFp = keyFingerprint(await issuerPublicKey(first));
      const newFp = keyFingerprint(await issuerPublicKey(second));
      const initial = await signedLogin(r, first);
      expect(initial.exit).toBe(0);
      expect(r.lines.some((line) => line.includes(oldFp))).toBe(true);
      expect(
        r.lines.some((line) =>
          line.toLowerCase().includes("as delivered by the host"),
        ),
      ).toBe(true);
      const service = createCloudLogin({
        root: r.sb.root,
        home: r.sb.home,
        deviceRoot: r.sb.deviceRoot,
        env: { FORGE_DEVICE_ID: "dev-1", FORGE_NO_BROWSER: "1" },
        signal: new AbortController().signal,
        handles: r.handles,
      });
      if (clear === "logout") await service.logout({});
      else if (clear === "disconnect") await service.remoteDisconnect({});
      else {
        rmSync(r.sb.credentials, { force: true });
        rmSync(r.sb.binding, { force: true });
      }
      const rotated = await signedLogin(r, second);
      expect(rotated.exit).not.toBe(0);
      const message = failure(rotated.envelope).message;
      expect(message).toContain(oldFp);
      expect(message).toContain(newFp);
      expect(message).toContain("forge auth login --accept-host-change ");
      const code = /--accept-host-change ([0-9a-f]{64})/.exec(message)?.[1];
      expect(code).toBeDefined();
      const accepted = await signedLogin(r, second, { acceptHostChange: code });
      expect(accepted.exit).toBe(0);
      expect(
        r.lines.some((line) => line.includes(oldFp) && line.includes(newFp)),
      ).toBe(true);
    } finally {
      r.sb.close();
    }
  }
}, 30_000);

test("second project and fresh checkout on the same host share the pinned host key", async () => {
  const r1 = rig();
  const r2 = rig();
  try {
    const first = await makeIssuerPair();
    const second = await makeIssuerPair();
    expect((await signedLogin(r1, first)).exit).toBe(0);
    writeFileSync(
      join(r2.sb.root, ".forge", "project.json"),
      `${JSON.stringify({ schema: 1, id: OTHER_PROJECT_ID })}\n`,
    );
    const shared: Rig = { ...r2, sb: { ...r2.sb, home: r1.sb.home } };
    const secondProject = await signedLogin(shared, second, {
      project: "beta",
      projectId: "beta-incarnation",
      zoneId: "beta-org",
    });
    expect(secondProject.exit).not.toBe(0);
    const spMsg = failure(secondProject.envelope).message;
    expect(spMsg).toContain("Signing key changed");
    expect(spMsg).toContain("beta-incarnation");
    expect(spMsg).toContain("beta-org");
    expect(spMsg).toContain("not known on this device");
    const sameKeySecondProject = await signedLogin(shared, first, {
      project: "beta",
      projectId: "beta-incarnation",
      zoneId: "beta-org",
    });
    expect(sameKeySecondProject.exit).toBe(0);
  } finally {
    r1.sb.close();
    r2.sb.close();
  }
}, 30_000);

test("fresh checkout sharing home refuses changed projectId or zoneId and changed host key", async () => {
  const r = rig();
  const fresh = sandbox();
  try {
    const first = await makeIssuerPair();
    const second = await makeIssuerPair();
    expect((await signedLogin(r, first)).exit).toBe(0);
    const other: Rig = { ...r, sb: { ...fresh, home: r.sb.home } };
    expect((await signedLogin(other, second)).exit).not.toBe(0);
    expect(
      (await signedLogin(other, first, { projectId: "other-incarnation" }))
        .exit,
    ).not.toBe(0);
    expect(
      (await signedLogin(other, first, { zoneId: "other-org" })).exit,
    ).not.toBe(0);
  } finally {
    r.sb.close();
    fresh.close();
  }
}, 30_000);

test("host that stops signing or changes scope at start is refused before opening a browser", async () => {
  const r = rig();
  try {
    const pair = await makeIssuerPair();
    expect((await signedLogin(r, pair)).exit).toBe(0);
    let launched = 0;
    const browser: DesktopLauncher = {
      resolve: () => ({ kind: "resolved", path: "/usr/bin/true" }),
      launch: () => {
        launched += 1;
        return Promise.resolve();
      },
    };
    const env = { FORGE_DEVICE_ID: "dev-1", DISPLAY: ":0" };
    const unsigned = await login(
      r,
      [() => json(startBody())],
      { browser, env },
      INPUT,
    );
    expect(unsigned.exit).not.toBe(0);
    expect(launched).toBe(0);
    expect(unsigned.net.calls).toHaveLength(1);
    const pairPub = await issuerPublicKey(pair);
    const sameGenZone = await login(
      r,
      [
        () =>
          json(
            startBody({
              scope: {
                projectId: "incarnation",
                zoneId: "evil-org",
                assignmentGeneration: 1,
                kid: "first",
                signingPublicKey: pairPub,
              },
            }),
          ),
      ],
      { browser, env },
      INPUT,
    );
    expect(sameGenZone.exit).not.toBe(0);
    expect(failure(sameGenZone.envelope).message).toContain(
      "assignment generation did not increase",
    );
    expect(launched).toBe(0);
    expect(sameGenZone.net.calls).toHaveLength(1);
    const wrongZone = await login(
      r,
      [
        () =>
          json(
            startBody({
              scope: {
                projectId: "incarnation",
                zoneId: "evil-org",
                assignmentGeneration: 2,
                kid: "first",
                signingPublicKey: pairPub,
              },
            }),
          ),
      ],
      { browser, env },
      INPUT,
    );
    expect(wrongZone.exit).not.toBe(0);
    expect(failure(wrongZone.envelope).message).toContain("evil-org");
    expect(launched).toBe(0);
    expect(wrongZone.net.calls).toHaveLength(1);
  } finally {
    r.sb.close();
  }
}, 30_000);

test("wrong accepted code refuses, unsigned or unchanged refuses, and right code updates the pin", async () => {
  const r = rig();
  try {
    const first = await makeIssuerPair();
    const second = await makeIssuerPair();
    expect(
      (
        await login(
          r,
          [() => json(startBody()), goodPoll(r)],
          {},
          { ...INPUT, acceptHostChange: "a".repeat(64) },
        )
      ).exit,
    ).not.toBe(0);
    expect(
      (await signedLogin(r, first, { acceptHostChange: "a".repeat(64) })).exit,
    ).not.toBe(0);
    expect((await signedLogin(r, first)).exit).toBe(0);
    expect(
      (await signedLogin(r, first, { acceptHostChange: "a".repeat(64) })).exit,
    ).not.toBe(0);
    const rotated = await signedLogin(r, second);
    expect(rotated.exit).not.toBe(0);
    const code = /--accept-host-change ([0-9a-f]{64})/.exec(
      failure(rotated.envelope).message,
    )?.[1];
    expect(code).toBeDefined();
    expect(
      (await signedLogin(r, second, { acceptHostChange: "0".repeat(64) })).exit,
    ).not.toBe(0);
    expect(
      (await signedLogin(r, second, { acceptHostChange: "not-a-code" })).exit,
    ).not.toBe(0);
    expect(
      (await signedLogin(r, second, { acceptHostChange: code })).exit,
    ).toBe(0);
    expect((await signedLogin(r, second)).exit).toBe(0);
  } finally {
    r.sb.close();
  }
}, 30_000);

test("changing trycloudflare tunnel host prints first-trust notice and refuses changed key at same address", async () => {
  const r = rig();
  try {
    const pair = await makeIssuerPair();
    const other = await makeIssuerPair();
    const fp = keyFingerprint(await issuerPublicKey(pair));
    const otherFp = keyFingerprint(await issuerPublicKey(other));
    const tunnelOrigin = "https://alpha-demo.trycloudflare.com";
    const first = await signedLogin(r, pair, { origin: tunnelOrigin });
    expect(first.exit).toBe(0);
    expect(r.lines.some((line) => line.includes(fp))).toBe(true);
    r.lines.length = 0;
    const second = await signedLogin(r, pair, { origin: tunnelOrigin });
    expect(second.exit).toBe(0);
    expect(r.lines.some((line) => line.includes(fp))).toBe(true);
    expect(
      r.lines.some((line) => line.toLowerCase().includes("without continuity")),
    ).toBe(true);
    const changed = await signedLogin(r, other, { origin: tunnelOrigin });
    expect(changed.exit).not.toBe(0);
    const msg = failure(changed.envelope).message;
    expect(msg).toContain(fp);
    expect(msg).toContain(otherFp);
    expect(msg).toContain("--accept-host-change ");
    const code = /--accept-host-change ([0-9a-f]{64})/.exec(msg)?.[1];
    expect(code).toBeDefined();
    r.lines.length = 0;
    const accepted = await signedLogin(r, other, {
      origin: tunnelOrigin,
      acceptHostChange: code,
    });
    expect(accepted.exit).toBe(0);
    expect(
      r.lines.some((line) => line.includes(fp) && line.includes(otherFp)),
    ).toBe(true);
  } finally {
    r.sb.close();
  }
}, 30_000);

test("damaged host-pins record and damaged saved enrollment report ACCOUNT_INTEGRITY", async () => {
  const r = rig();
  try {
    const files = openCloudFiles(r.sb.home);
    files.write("host-pins.json", "{ broken");
    const pair = await makeIssuerPair();
    const result = await signedLogin(r, pair);
    expect(failure(result.envelope).code).toBe("ACCOUNT_INTEGRITY");
  } finally {
    r.sb.close();
  }
  const r2 = rig();
  try {
    await seedPrior(r2);
    const saved = JSON.parse(readFileSync(r2.sb.credentials, "utf8")) as {
      schema: 1;
      entries: Record<string, Record<string, unknown>>;
    };
    const key = Object.keys(saved.entries)[0]!;
    saved.entries[key]!.enrollment = {
      signingPublicKey: "A".repeat(43),
      binding: { projectId: "p", zoneId: "z" },
      signature: [],
    };
    writeFileSync(r2.sb.credentials, JSON.stringify(saved, null, 2));
    expect(() =>
      credentialStore(openCloudFiles(r2.sb.home)).lookup(
        { origin: ORIGIN, identity: PROJECT_ID, project: PROJECT },
        r2.clk.now(),
      ),
    ).toThrow(
      expect.objectContaining({
        error: expect.objectContaining({
          code: "ACCOUNT_INTEGRITY",
        }) as unknown,
      }),
    );
  } finally {
    r2.sb.close();
  }
}, 30_000);

test("assignmentGeneration must be at least 1 and cannot decrease for the same host and project", async () => {
  const r = rig();
  try {
    const pair = await makeIssuerPair();
    expect(
      (await signedLogin(r, pair, { assignmentGeneration: 0 })).exit,
    ).not.toBe(0);
    expect((await signedLogin(r, pair, { assignmentGeneration: 2 })).exit).toBe(
      0,
    );
    expect(
      (await signedLogin(r, pair, { assignmentGeneration: 1 })).exit,
    ).not.toBe(0);
    expect((await signedLogin(r, pair, { assignmentGeneration: 3 })).exit).toBe(
      0,
    );
  } finally {
    r.sb.close();
  }
}, 30_000);

test("verifyLogin refuses http origin, mismatched expiry, bad signature length, and non-canonical key", async () => {
  const pair = await makeIssuerPair();
  const keys = deviceKeys();
  const nowMs = Date.UTC(2026, 0, 1);
  const now = Math.floor(nowMs / 1000);
  const exp = now + 3600;
  const pub = await issuerPublicKey(pair);
  const makeText = async (
    origin: string,
    override: {
      exp?: number;
      credExpMs?: number;
      signature?: number[];
      signingPublicKey?: string;
    } = {},
  ) => {
    const binding = {
      issuer: origin,
      kid: "first",
      origin,
      project: PROJECT,
      projectId: "incarnation",
      zoneId: "org",
      assignmentGeneration: 1,
      deviceId: "dev-1",
      principalId: "owner",
      credentialId: "0123456789abcdef",
      deviceKeyId: keys.deviceKeyId,
      iat: now,
      exp: override.exp ?? exp,
    };
    const signature =
      override.signature ??
      Array.from(
        new Uint8Array(
          await crypto.subtle.sign(
            "Ed25519",
            pair.privateKey,
            canonicalBinding(binding),
          ),
        ),
      );
    const text = credentialJson(nowMs, {
      expiresAt: new Date(override.credExpMs ?? exp * 1000).toISOString(),
      binding: {
        binding,
        signature,
        signingPublicKey: override.signingPublicKey ?? pub,
      },
    });
    return {
      text,
      scope: {
        projectId: "incarnation",
        zoneId: "org",
        assignmentGeneration: 1,
        kid: "first",
        signingPublicKey: override.signingPublicKey ?? pub,
      },
    };
  };
  const httpCase = await makeText("http://127.0.0.1:8787");
  await expect(
    verifyLogin(
      httpCase.text,
      httpCase.scope,
      { origin: "http://127.0.0.1:8787", project: PROJECT },
      keys,
      nowMs,
      undefined,
    ),
  ).rejects.toThrow();
  const mismatch = await makeText(ORIGIN, { exp: exp - 1 });
  await expect(
    verifyLogin(mismatch.text, mismatch.scope, INPUT, keys, nowMs, undefined),
  ).rejects.toThrow();
  const badLen = await makeText(ORIGIN, {
    signature: Array.from({ length: 63 }, () => 1),
  });
  await expect(
    verifyLogin(badLen.text, badLen.scope, INPUT, keys, nowMs, undefined),
  ).rejects.toThrow();
  const raw = Buffer.from(pub, "base64url");
  const last = raw[31]!;
  const nonCanonical = Buffer.from(pub, "base64url").toString("base64url");
  const alteredLast =
    nonCanonical.slice(0, 42) +
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".charAt(
      ((last & 3) << 4) | 1,
    );
  const nonCanonCase = await makeText(ORIGIN, {
    signingPublicKey: alteredLast,
  });
  await expect(
    verifyLogin(
      nonCanonCase.text,
      nonCanonCase.scope,
      INPUT,
      keys,
      nowMs,
      undefined,
    ),
  ).rejects.toThrow();
}, 30_000);

test("checkPin refuses dropped signing, changed key, changed projectId or zoneId, and decreasing generation", () => {
  const prevPin = {
    signingPublicKey: "A".repeat(43),
    project: {
      projectId: "p1",
      zoneId: "z1",
      assignmentGeneration: 2,
    },
  };
  const next = {
    signingPublicKey: "A".repeat(43),
    projectId: "p1",
    zoneId: "z1",
    assignmentGeneration: 2,
    kid: "k",
  };
  expect(() => checkPin(prevPin, undefined, INPUT)).toThrow();
  expect(() =>
    checkPin(prevPin, { ...next, signingPublicKey: "B".repeat(43) }, INPUT),
  ).toThrow();
  expect(() =>
    checkPin(prevPin, { ...next, projectId: "p2" }, INPUT),
  ).toThrow();
  expect(() => checkPin(prevPin, { ...next, zoneId: "z2" }, INPUT)).toThrow();
  expect(() =>
    checkPin(prevPin, { ...next, assignmentGeneration: 1 }, INPUT),
  ).toThrow();
  const code = /--accept-host-change ([0-9a-f]{64})/.exec(
    (() => {
      try {
        checkPin(
          prevPin,
          { ...next, zoneId: "z2", assignmentGeneration: 3 },
          INPUT,
          undefined,
          true,
        );
        return "";
      } catch (error) {
        return error instanceof ForgeFailure ? error.error.message : "";
      }
    })(),
  )?.[1];
  expect(code).toBeDefined();
  expect(() =>
    checkPin(
      prevPin,
      { ...next, zoneId: "z2", assignmentGeneration: 4 },
      INPUT,
      code,
      true,
    ),
  ).toThrow();
  expect(() =>
    checkPin(
      { ...prevPin, project: { ...prevPin.project, assignmentGeneration: 1 } },
      { ...next, zoneId: "z2", assignmentGeneration: 3 },
      INPUT,
      code,
      true,
    ),
  ).toThrow();
  expect(() =>
    checkPin(
      { ...prevPin, project: { ...prevPin.project, projectId: "p2" } },
      { ...next, projectId: "p2", zoneId: "z2", assignmentGeneration: 3 },
      INPUT,
      code,
      true,
    ),
  ).toThrow();
}, 30_000);

test("organization move and key change use one exact confirmation code, never repeat host text, and keep pins intact on failure", async () => {
  const r = rig();
  try {
    const first = await makeIssuerPair();
    const second = await makeIssuerPair();
    const firstFp = keyFingerprint(await issuerPublicKey(first));
    const secondFp = keyFingerprint(await issuerPublicKey(second));
    expect(
      (
        await signedLogin(r, first, {
          zoneId: "org-a",
          assignmentGeneration: 2,
        })
      ).exit,
    ).toBe(0);
    const pinsPath = join(r.sb.home, ".forge", "cloud", HOST_PIN_FILE);
    const savedPins = readFileSync(pinsPath, "utf8");
    const refusedDefault = await signedLogin(r, first, {
      zoneId: "org-b",
      assignmentGeneration: 3,
    });
    expect(refusedDefault.exit).not.toBe(0);
    const msg = failure(refusedDefault.envelope).message;
    expect(msg).toContain("org-a");
    expect(msg).toContain("org-b");
    expect(msg).toContain("--accept-host-change ");
    expect(msg).not.toContain("--accept-organization");
    expect(readFileSync(pinsPath, "utf8")).toBe(savedPins);
    for (const gen of [1, 2]) {
      const badGen = await signedLogin(r, first, {
        zoneId: "org-b",
        assignmentGeneration: gen,
      });
      expect(badGen.exit).not.toBe(0);
      expect(failure(badGen.envelope).message).not.toContain(
        "--accept-host-change",
      );
      expect(readFileSync(pinsPath, "utf8")).toBe(savedPins);
    }
    const badProject = await signedLogin(r, first, {
      projectId: "other-incarnation",
      zoneId: "org-a",
      assignmentGeneration: 2,
    });
    expect(badProject.exit).not.toBe(0);
    expect(failure(badProject.envelope).message).not.toContain(
      "--accept-host-change",
    );
    const bothRefused = await signedLogin(r, second, {
      zoneId: "org-b",
      assignmentGeneration: 3,
    });
    expect(bothRefused.exit).not.toBe(0);
    const bothMsg = failure(bothRefused.envelope).message;
    expect(bothMsg).toContain(firstFp);
    expect(bothMsg).toContain(secondFp);
    expect(bothMsg).toContain("org-a");
    expect(bothMsg).toContain("org-b");
    const bothCode = /--accept-host-change ([0-9a-f]{64})/.exec(bothMsg)?.[1];
    expect(bothCode).toBeDefined();
    expect(
      (
        await signedLogin(r, first, {
          zoneId: "org-b",
          assignmentGeneration: 3,
          acceptHostChange: bothCode,
        })
      ).exit,
    ).not.toBe(0);
    expect(readFileSync(pinsPath, "utf8")).toBe(savedPins);
    const acceptedBoth = await signedLogin(r, second, {
      zoneId: "org-b",
      assignmentGeneration: 3,
      acceptHostChange: bothCode,
    });
    expect(acceptedBoth.exit).toBe(0);
    expect(
      r.lines.some((line) => line.includes(firstFp) && line.includes(secondFp)),
    ).toBe(true);
    expect(
      r.lines.some((line) => line.includes("org-a") && line.includes("org-b")),
    ).toBe(true);
    const updated = JSON.parse(readFileSync(pinsPath, "utf8")) as {
      hosts: Record<string, string>;
      projects: Record<
        string,
        { projectId: string; zoneId: string; assignmentGeneration: number }
      >;
    };
    expect(updated.projects[`${ORIGIN}|${PROJECT}`]).toEqual({
      projectId: "incarnation",
      zoneId: "org-b",
      assignmentGeneration: 3,
    });
  } finally {
    r.sb.close();
  }
}, 30_000);

test("shared origin checks refuse trailing dots, host ids refuse bad grammar without echo, and start refuses changed key before browser", async () => {
  expect(() => validateOrigin("https://forge.example.test.")).toThrow();
  expect(() => validateStoredOrigin("https://forge.example.test.")).toThrow();
  const r = rig();
  try {
    const first = await makeIssuerPair();
    const second = await makeIssuerPair();
    const badId = "bad org\u001b[2J; rm -rf";
    const badStart = await signedLogin(r, first, { zoneId: badId });
    expect(badStart.exit).not.toBe(0);
    expect(failure(badStart.envelope).message).not.toContain(badId);
    expect((await signedLogin(r, first)).exit).toBe(0);
    let launched = 0;
    const browser: DesktopLauncher = {
      resolve: () => ({ kind: "resolved", path: "/usr/bin/true" }),
      launch: () => {
        launched += 1;
        return Promise.resolve();
      },
    };
    const env = { FORGE_DEVICE_ID: "dev-1", DISPLAY: ":0" };
    const changedAtStart = await signedLogin(r, second, { browser });
    expect(changedAtStart.exit).not.toBe(0);
    expect(changedAtStart.net.calls).toHaveLength(1);
    expect(launched).toBe(0);
    const otherSb = sandbox();
    try {
      writeFileSync(
        join(otherSb.root, ".forge", "project.json"),
        `${JSON.stringify({ schema: 1, id: OTHER_PROJECT_ID })}\n`,
      );
      const otherRig: Rig = { ...r, sb: otherSb };
      const unpinnedMismatch = await signedLogin(otherRig, second, {
        startSigningPublicKey: await issuerPublicKey(first),
        browser,
        project: "other-proj",
      });
      expect(unpinnedMismatch.exit).not.toBe(0);
      expect(failure(unpinnedMismatch.envelope).message).toContain(
        "changed between login start and approval",
      );
    } finally {
      otherSb.close();
    }
    const firstPub = await issuerPublicKey(first);
    const droppedPoll = await login(
      r,
      [
        () =>
          json(
            startBody({
              scope: {
                projectId: "incarnation",
                zoneId: "org",
                assignmentGeneration: 1,
                kid: "first",
                signingPublicKey: firstPub,
              },
            }),
          ),
        goodPoll(r),
      ],
      { browser, env },
      INPUT,
    );
    expect(droppedPoll.exit).not.toBe(0);
  } finally {
    r.sb.close();
  }
}, 30_000);

test("start scope without signingPublicKey refuses before browser launch whether unpinned or pinned", async () => {
  for (const pinned of [false, true] as const) {
    const r = rig();
    try {
      const pair = await makeIssuerPair();
      if (pinned) expect((await signedLogin(r, pair)).exit).toBe(0);
      let launched = 0;
      const browser: DesktopLauncher = {
        resolve: () => ({ kind: "resolved", path: "/usr/bin/true" }),
        launch: () => {
          launched += 1;
          return Promise.resolve();
        },
      };
      const env = { FORGE_DEVICE_ID: "dev-1", DISPLAY: ":0" };
      const result = await login(
        r,
        [
          () =>
            json(
              startBody({
                scope: {
                  projectId: "incarnation",
                  zoneId: "org",
                  assignmentGeneration: 1,
                  kid: "first",
                },
              }),
            ),
        ],
        { browser, env },
        INPUT,
      );
      expect(result.exit).not.toBe(0);
      expect(result.net.calls).toHaveLength(1);
      expect(launched).toBe(0);
    } finally {
      r.sb.close();
    }
  }
}, 30_000);

test("host-pins.json rejects malformed fields and unsigned saves preserve an existing pin", async () => {
  const r = rig();
  try {
    const files = openCloudFiles(r.sb.home);
    const badDocs = [
      {
        schema: 1,
        hosts: { "https://forge.example.test.": "A".repeat(43) },
        projects: {},
      },
      {
        schema: 1,
        hosts: {},
        projects: {
          [`${ORIGIN}|${PROJECT}`]: {
            projectId: "bad id",
            zoneId: "org",
            assignmentGeneration: 1,
          },
        },
      },
      {
        schema: 1,
        hosts: {},
        projects: {
          [`${ORIGIN}|${PROJECT}`]: {
            projectId: "incarnation",
            zoneId: "org",
            assignmentGeneration: 0,
          },
        },
      },
      { schema: 1, hosts: {}, projects: {}, extra: true },
      {
        schema: 1,
        hosts: {},
        projects: {
          [`${ORIGIN}|${PROJECT}`]: {
            projectId: "incarnation",
            zoneId: "org",
            assignmentGeneration: 1,
          },
        },
      },
    ];
    for (const doc of badDocs) {
      files.write(HOST_PIN_FILE, JSON.stringify(doc));
      expect(() =>
        credentialStore(files).hostPin?.({ origin: ORIGIN, project: PROJECT }),
      ).toThrow(
        expect.objectContaining({
          error: expect.objectContaining({
            code: "ACCOUNT_INTEGRITY",
          }) as unknown,
        }),
      );
    }
  } finally {
    r.sb.close();
  }
  const r2 = rig();
  try {
    const first = await makeIssuerPair();
    const second = await makeIssuerPair();
    expect((await signedLogin(r2, first)).exit).toBe(0);
    const store = credentialStore(openCloudFiles(r2.sb.home), {
      handles: r2.handles,
    });
    const entryVal = {
      ...entry(r2.clk.now()),
      origin: ORIGIN,
      identity: PROJECT_ID,
      project: PROJECT,
    };
    await expect(store.save(entryVal, () => "created")).rejects.toThrow();
    await expect(store.replace(entryVal, () => "created")).rejects.toThrow();
    const firstFp = keyFingerprint(await issuerPublicKey(first));
    const rotated = await signedLogin(r2, second);
    expect(failure(rotated.envelope).message).toContain(firstFp);
  } finally {
    r2.sb.close();
  }
}, 30_000);

test("pins are kept when first-login read-back fails", async () => {
  const r1 = rig();
  try {
    const first = await makeIssuerPair();
    const second = await makeIssuerPair();
    const firstPub = await issuerPublicKey(first);
    let deviceKeyId = "";
    const guard =
      process.platform === "win32"
        ? privateFileGuard(windowsPrivateFiles(), { requireOwner: true })
        : undefined;
    const failedFirst = await login(
      r1,
      [
        ({ body }) => {
          deviceKeyId = (body as { deviceKeyId: string }).deviceKeyId;
          return json(
            startBody({
              scope: {
                projectId: "incarnation",
                zoneId: "org",
                assignmentGeneration: 1,
                kid: "first",
                signingPublicKey: firstPub,
              },
            }),
          );
        },
        async () => {
          const now = Math.floor(r1.clk.now() / 1000);
          const credExpiresAt = new Date(
            r1.clk.now() + 30 * 86_400_000,
          ).toISOString();
          const binding = {
            issuer: ORIGIN,
            kid: "first",
            origin: ORIGIN,
            project: PROJECT,
            projectId: "incarnation",
            zoneId: "org",
            assignmentGeneration: 1,
            deviceId: "dev-1",
            credentialId: "0123456789abcdef",
            principalId: "owner",
            deviceKeyId,
            iat: now,
            exp: Math.floor(Date.parse(credExpiresAt) / 1000),
          };
          const sig = Array.from(
            new Uint8Array(
              await crypto.subtle.sign(
                "Ed25519",
                first.privateKey,
                canonicalBinding(binding),
              ),
            ),
          );
          return approved(
            credentialJson(r1.clk.now(), {
              expiresAt: credExpiresAt,
              binding: {
                binding,
                signature: sig,
                signingPublicKey: firstPub,
              },
            }),
          );
        },
      ],
      {
        security: {
          parent: (path, childExists) => guard?.parent(path, childExists),
          directory(path, created) {
            guard?.directory(path, created);
          },
          file(path) {
            guard?.file(path);
            if (basename(path) === "credentials.json") {
              const text = readFileSync(path, "utf8");
              if (text.includes("0123456789abcdef")) throw new Error("acl");
            }
          },
        },
      },
      INPUT,
    );
    expect(failedFirst.exit).not.toBe(0);
    const pinsPath = join(r1.sb.home, ".forge", "cloud", HOST_PIN_FILE);
    expect(existsSync(pinsPath)).toBe(true);
    const afterFail = await signedLogin(r1, second);
    expect(afterFail.exit).not.toBe(0);
    expect(failure(afterFail.envelope).message).toContain(
      "Signing key changed",
    );
  } finally {
    r1.sb.close();
  }
}, 30_000);

test("verifyLogin never produces a confirmation code for a forged signature or changed org between start and answer", async () => {
  const first = await makeIssuerPair();
  const second = await makeIssuerPair();
  const keys = deviceKeys();
  const nowMs = Date.UTC(2026, 0, 1);
  const now = Math.floor(nowMs / 1000);
  const exp = now + 3600;
  const firstPub = await issuerPublicKey(first);
  const secondPub = await issuerPublicKey(second);
  const binding = {
    issuer: ORIGIN,
    kid: "first",
    origin: ORIGIN,
    project: PROJECT,
    projectId: "incarnation",
    zoneId: "org-b",
    assignmentGeneration: 2,
    deviceId: "dev-1",
    principalId: "owner",
    credentialId: "0123456789abcdef",
    deviceKeyId: keys.deviceKeyId,
    iat: now,
    exp,
  };
  const goodSig = Array.from(
    new Uint8Array(
      await crypto.subtle.sign(
        "Ed25519",
        second.privateKey,
        canonicalBinding(binding),
      ),
    ),
  );
  const pin = {
    signingPublicKey: firstPub,
    project: {
      projectId: "incarnation",
      zoneId: "org-a",
      assignmentGeneration: 1,
    },
  };
  const forged = credentialJson(nowMs, {
    expiresAt: new Date(exp * 1000).toISOString(),
    binding: {
      binding,
      signature: Array.from({ length: 64 }, () => 1),
      signingPublicKey: secondPub,
    },
  });
  await expect(
    verifyLogin(
      forged,
      {
        projectId: "incarnation",
        zoneId: "org-b",
        assignmentGeneration: 2,
        kid: "first",
        signingPublicKey: secondPub,
      },
      INPUT,
      keys,
      nowMs,
      pin,
    ),
  ).rejects.toThrow(
    expect.objectContaining({
      error: expect.objectContaining({
        message: expect.not.stringContaining("--accept-host-change") as unknown,
      }) as unknown,
    }),
  );
  const orgMismatch = credentialJson(nowMs, {
    expiresAt: new Date(exp * 1000).toISOString(),
    binding: { binding, signature: goodSig, signingPublicKey: secondPub },
  });
  await expect(
    verifyLogin(
      orgMismatch,
      {
        projectId: "incarnation",
        zoneId: "org-a",
        assignmentGeneration: 2,
        kid: "first",
        signingPublicKey: secondPub,
      },
      INPUT,
      keys,
      nowMs,
      pin,
    ),
  ).rejects.toThrow(
    expect.objectContaining({
      error: expect.objectContaining({
        message: expect.not.stringContaining("--accept-host-change") as unknown,
      }) as unknown,
    }),
  );
}, 30_000);

test("remove with usedElsewhere keeps both the shared credential and host-pins.json", async () => {
  const r = rig();
  try {
    const first = await makeIssuerPair();
    expect((await signedLogin(r, first)).exit).toBe(0);
    const pinsPath = join(r.sb.home, ".forge", "cloud", HOST_PIN_FILE);
    const pinsBefore = readFileSync(pinsPath, "utf8");
    const credsBefore = readFileSync(r.sb.credentials, "utf8");
    let bindingRemoved = false;
    const store = credentialStore(openCloudFiles(r.sb.home), {
      handles: r.handles,
    });
    const removed = await store.remove(
      { origin: ORIGIN, identity: PROJECT_ID, project: PROJECT },
      {
        checkActive: () => {},
        usedElsewhere: () => true,
        checkBinding: (id) => {
          expect(id).toBeUndefined();
        },
        removeBinding: (id) => {
          expect(id).toBeUndefined();
          bindingRemoved = true;
        },
      },
    );
    expect(removed).toBeUndefined();
    expect(bindingRemoved).toBe(true);
    expect(readFileSync(r.sb.credentials, "utf8")).toBe(credsBefore);
    expect(readFileSync(pinsPath, "utf8")).toBe(pinsBefore);
  } finally {
    r.sb.close();
  }
}, 30_000);

test("only a person at a terminal can confirm a changed host before network access", async () => {
  const r = rig();
  try {
    const first = await makeIssuerPair();
    const second = await makeIssuerPair();
    expect((await signedLogin(r, first)).exit).toBe(0);
    const agent = await signedLogin(r, second, { agent: true });
    const message = failure(agent.envelope).message;
    expect(message).toContain("own terminal");
    expect(message).toContain(keyFingerprint(await issuerPublicKey(first)));
    expect(message).toContain(keyFingerprint(await issuerPublicKey(second)));
    expect(message).not.toContain("--accept-host-change");
    const person = await signedLogin(r, second);
    const code = /--accept-host-change ([0-9a-f]{64})/.exec(
      failure(person.envelope).message,
    )?.[1];
    expect(code).toBeDefined();
    expect(message).not.toContain(code!);
    const denied = await signedLogin(r, second, {
      agent: true,
      acceptHostChange: code,
    });
    expect(denied.net.calls).toHaveLength(0);
    const piped = await login(
      r,
      [],
      { terminal: { stdin: false, stderr: true } },
      { ...INPUT, acceptHostChange: code },
    );
    expect(piped.net.calls).toHaveLength(0);
  } finally {
    r.sb.close();
  }
}, 5_000);

test("first contact reports the fingerprint before approval and in both JSON results", async () => {
  const r = rig();
  try {
    const pair = await makeIssuerPair();
    const fingerprint = keyFingerprint(await issuerPublicKey(pair));
    const result = await signedLogin(r, pair, { agent: true });
    expect(r.lines[0]).toContain(fingerprint);
    expect(r.lines[0]).toContain(ORIGIN);
    const line = r.lines.find((value) => value.startsWith(PENDING_PREFIX))!;
    expect(JSON.parse(line.slice(PENDING_PREFIX.length))).toMatchObject({
      fingerprint,
    });
    expect(result.envelope).toMatchObject({
      ok: true,
      result: { fingerprint },
    });
  } finally {
    r.sb.close();
  }
}, 5_000);

test("unsigned first contact warns before approval and in the result", async () => {
  const r = rig();
  try {
    const result = await login(r, [() => json(startBody()), goodPoll(r)]);
    expect(r.lines[0]).toContain("does not sign logins");
    expect(r.lines[0]).toContain("cannot be detected");
    expect(result.envelope).toMatchObject({
      ok: true,
      result: { warning: r.lines[0] },
    });
  } finally {
    r.sb.close();
  }
}, 5_000);

async function changedHost(r: Rig) {
  const first = await makeIssuerPair();
  const second = await makeIssuerPair();
  expect((await signedLogin(r, first)).exit).toBe(0);
  const refused = await signedLogin(r, second);
  const code = acceptCode(failure(refused.envelope).message);
  expect(code).toBeDefined();
  r.lines.length = 0;
  return { first, second, code: code! };
}
const acceptCode = (message: string) =>
  /--accept-host-change ([0-9a-f]{64})/.exec(message)?.[1];
const trustFiles = (r: Rig) => ({
  ...snapshot(r.sb),
  pins: read(join(r.sb.home, ".forge", "cloud", HOST_PIN_FILE)),
  tokens: [...r.secrets],
});

test("a typed code showing the host and both fingerprints saves a changed key before the browser opens", async () => {
  const r = rig();
  try {
    const { first, second, code } = await changedHost(r);
    const asked: string[] = [];
    const accepted = await signedLogin(r, second, {
      acceptHostChange: code,
      readCode: (ask, typed) => {
        expect(r.lines).toEqual([]);
        asked.push(ask);
        return Promise.resolve(typed);
      },
    });
    expect(accepted.exit).toBe(0);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain(ORIGIN);
    expect(asked[0]).toContain(keyFingerprint(await issuerPublicKey(first)));
    expect(asked[0]).toContain(keyFingerprint(await issuerPublicKey(second)));
    expect(trustFiles(r).pins).toContain(await issuerPublicKey(second));
  } finally {
    r.sb.close();
  }
}, 5_000);

const REFUSED_ANSWERS: Record<string, CloudLoginDeps["readCode"]> = {
  "a wrong code": () => Promise.resolve("0000-0000"),
  "an empty answer": () => Promise.resolve(""),
  "a closed terminal": () => Promise.resolve(undefined),
  "a late right code": (_ask, code, deadline) => {
    const clockSpy = spyOn(performance, "now").mockReturnValue(deadline);
    queueMicrotask(() => queueMicrotask(() => clockSpy.mockRestore()));
    return Promise.resolve(code);
  },
};
for (const [name, readCode] of Object.entries(REFUSED_ANSWERS))
  test(`${name} refuses a changed host key and leaves every saved file unchanged`, async () => {
    const r = rig();
    try {
      const { second, code } = await changedHost(r);
      const before = trustFiles(r);
      expect(before.pins).not.toBeNull();
      expect(before.credentials).not.toBeNull();
      const refused = await signedLogin(r, second, {
        acceptHostChange: code,
        readCode,
      });
      expect(failure(refused.envelope).code).toBe("APPROVAL_REQUIRED");
      expect(refused.net.calls).toHaveLength(1);
      expect(r.lines).toEqual([]);
      expect(trustFiles(r)).toEqual(before);
    } finally {
      r.sb.close();
    }
  }, 5_000);

test("a changed host key is refused when no terminal reader is supplied", async () => {
  const r = rig();
  try {
    const { first, second, code } = await changedHost(r);
    const before = trustFiles(r);
    const scope = {
      projectId: "incarnation",
      zoneId: "org",
      assignmentGeneration: 1,
      kid: "first",
      signingPublicKey: await issuerPublicKey(second),
    };
    const refused = await login(
      r,
      [() => json(startBody({ scope }))],
      { terminal: { stdin: true, stderr: true } },
      { ...INPUT, acceptHostChange: code },
    );
    expect(failure(refused.envelope).code).toBe("APPROVAL_REQUIRED");
    expect(trustFiles(r)).toEqual(before);
    expect(before.pins).toContain(await issuerPublicKey(first));
  } finally {
    r.sb.close();
  }
}, 5_000);

test("checkPin refuses an exact accepted change when no person is attending", async () => {
  const first = await issuerPublicKey(await makeIssuerPair());
  const second = await issuerPublicKey(await makeIssuerPair());
  const next = {
    signingPublicKey: second,
    projectId: "p1",
    zoneId: "z1",
    assignmentGeneration: 1,
  };
  const pin = { signingPublicKey: first };
  const refusal = (attended: boolean, accept?: string) => {
    try {
      checkPin(pin, next, INPUT, accept, attended);
    } catch (error) {
      if (error instanceof ForgeFailure) return error.error.message;
      throw error;
    }
    return undefined;
  };
  const code = acceptCode(refusal(true)!);
  expect(code).toBeDefined();
  expect(refusal(true, code)).toBeUndefined();
  expect(refusal(false, code)).toContain("own terminal");
  expect(() => checkPin(pin, next, INPUT, code)).toThrow("own terminal");
}, 5_000);

test("a host key that changes again before the answer is refused with the new code", async () => {
  const r = rig();
  try {
    const { second, code } = await changedHost(r);
    const third = await makeIssuerPair();
    const before = trustFiles(r);
    const refused = await signedLogin(r, third, {
      acceptHostChange: code,
      startSigningPublicKey: await issuerPublicKey(second),
    });
    const { message } = failure(refused.envelope);
    expect(message).toContain("changed between login start and approval");
    expect(message).toContain(keyFingerprint(await issuerPublicKey(third)));
    const fresh = acceptCode(message);
    expect(fresh).toBeDefined();
    expect(fresh).not.toBe(code);
    expect(trustFiles(r)).toEqual(before);
    expect(
      (await signedLogin(r, third, { acceptHostChange: fresh })).exit,
    ).toBe(0);
  } finally {
    r.sb.close();
  }
}, 5_000);

test("a saved host key replaced while waiting is refused with the new code", async () => {
  const r = rig();
  try {
    const { second, code } = await changedHost(r);
    const third = await issuerPublicKey(await makeIssuerPair());
    const pins = join(r.sb.home, ".forge", "cloud", HOST_PIN_FILE);
    let replaced = trustFiles(r);
    const refused = await signedLogin(r, second, {
      acceptHostChange: code,
      beforeAnswer: () => {
        const saved = JSON.parse(readFileSync(pins, "utf8")) as {
          hosts: Record<string, string>;
        };
        saved.hosts[ORIGIN] = third;
        writeFileSync(pins, JSON.stringify(saved));
        replaced = trustFiles(r);
      },
    });
    const fresh = acceptCode(failure(refused.envelope).message);
    expect(fresh).toBeDefined();
    expect(fresh).not.toBe(code);
    expect(trustFiles(r)).toEqual(replaced);
  } finally {
    r.sb.close();
  }
}, 5_000);

test("a host key change whose credential save fails tells the caller the new host key was kept and succeeds on plain retry", async () => {
  const r = rig();
  try {
    const { second, code } = await changedHost(r);
    const secondPub = await issuerPublicKey(second);
    const guard =
      process.platform === "win32"
        ? privateFileGuard(windowsPrivateFiles(), { requireOwner: true })
        : undefined;
    let failedOnce = false;
    const failed = await signedLogin(r, second, {
      acceptHostChange: code,
      security: {
        parent: (path, childExists) => guard?.parent(path, childExists),
        directory(path, created) {
          guard?.directory(path, created);
        },
        file(path) {
          guard?.file(path);
          if (
            !failedOnce &&
            basename(path) === CREDENTIAL_FILE &&
            readFileSync(path, "utf8").includes(secondPub)
          ) {
            failedOnce = true;
            throw new Error("acl");
          }
        },
      },
    });
    expect(failedOnce).toBe(true);
    expect(failed.exit).not.toBe(0);
    const message = failure(failed.envelope).message;
    expect(message).toContain("new host key was kept");
    expect(message).toContain("forge auth login");
    const pinsPath = join(r.sb.home, ".forge", "cloud", HOST_PIN_FILE);
    expect(readFileSync(pinsPath, "utf8")).toContain(secondPub);
    expect(readFileSync(r.sb.credentials, "utf8")).not.toContain(secondPub);
    const withOldCode = await signedLogin(r, second, {
      acceptHostChange: code,
    });
    expect(withOldCode.exit).not.toBe(0);
    const retried = await signedLogin(r, second);
    expect(retried.exit).toBe(0);
    expect(readFileSync(r.sb.credentials, "utf8")).toContain(secondPub);
    expect(readFileSync(pinsPath, "utf8")).toContain(secondPub);
  } finally {
    r.sb.close();
  }
}, 30_000);

test("login with only --origin binds the project from the matching saved tunnel login", async () => {
  const r = rig();
  try {
    const tunnelOne = "https://one.trycloudflare.com";
    const tunnelTwo = "https://two.trycloudflare.com";
    const project = "alpha";
    const store = credentialStore(openCloudFiles(r.sb.home), {
      wait: () => Promise.resolve(),
      handles: r.handles,
    });
    const firstSaved = entry(r.clk.now(), {
      origin: tunnelOne,
      project,
      id: "aaaaaaaaaaaaaaaa",
      token: tokenFor("aaaaaaaaaaaaaaaa", "A".repeat(43)),
    });
    const secondSaved = entry(r.clk.now(), {
      origin: tunnelTwo,
      project,
      id: "bbbbbbbbbbbbbbbb",
      token: tokenFor("bbbbbbbbbbbbbbbb", "B".repeat(43)),
    });
    await store.save(firstSaved);
    await store.save(secondSaved);
    const { envelope, net, exit } = await login(
      r,
      [() => json(startBody({ project })), pending, goodPoll(r)],
      {},
      { origin: tunnelOne },
    );
    expect(exit).toBe(0);
    expect(envelope).toMatchObject({
      ok: true,
      op: "cloud.login",
      status: "OK",
      result: {
        origin: tunnelOne,
        project,
        tokenId: "0123456789abcdef",
      },
    });
    expectNoSecrets(envelope, r.lines);
    expect(net.calls.map((c) => c.url)).toEqual([
      `${tunnelOne}/p/${project}/loginstart`,
      `${tunnelOne}/p/${project}/loginpoll`,
      `${tunnelOne}/p/${project}/loginpoll`,
    ]);
    expect(JSON.parse(read(r.sb.localBinding) ?? "")).toEqual(
      bindingFor({ origin: tunnelOne, project }),
    );
    const readStore = credentialStore(openCloudFiles(r.sb.home), {
      handles: r.handles,
    });
    const refreshed = await resolveCredential(
      readStore,
      { origin: tunnelOne, identity: PROJECT_ID, project },
      r.clk.now(),
    );
    expect(refreshed.token).toBe(tokenFor());
    const sibling = await resolveCredential(
      readStore,
      { origin: tunnelTwo, identity: PROJECT_ID, project },
      r.clk.now(),
    );
    expect(sibling.token).toBe(secondSaved.token);
  } finally {
    r.sb.close();
  }
}, 30_000);
