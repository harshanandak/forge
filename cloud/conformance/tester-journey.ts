import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const ORIGIN = "http://127.0.0.1:8789";
const PROJECT = "ci-tester-v3";
const ISSUER = "https://clerk.test";
const TESTER_SUBJECT = "user_ConformanceTester";
const ADMIN_TOKEN = randomBytes(24).toString("base64url");
const V3_SEAL_KEY = randomBytes(32).toString("base64url");
const OWNED_DIR =
  process.env.TESTER_STATE_DIR ?? mkdtempSync(join(tmpdir(), "forge-tester-"));
const TEMP_OWNED = process.env.TESTER_STATE_DIR === undefined;

const ready = () =>
  fetch(`${ORIGIN}/fixture/ready`, { signal: AbortSignal.timeout(1000) });

let worker: ChildProcess | undefined;

async function start(): Promise<void> {
  mkdirSync(OWNED_DIR, { recursive: true });
  const logPath = join(OWNED_DIR, "wrangler-tester.log");
  const log = openSync(logPath, "w");
  worker = spawn(
    "bun",
    [
      "x",
      "wrangler",
      "dev",
      "--local",
      "--config",
      "wrangler.tester-test.jsonc",
      "--var",
      `ADMIN_TOKEN:${ADMIN_TOKEN}`,
      "--var",
      `V3_SEAL_KEY:${V3_SEAL_KEY}`,
      "--persist-to",
      join(OWNED_DIR, "state"),
    ],
    {
      detached: process.platform !== "win32",
      stdio: ["ignore", log, log],
      windowsHide: true,
    },
  );
  closeSync(log);
  for (let n = 0; n < 60; n++) {
    try {
      if ((await ready()).ok) return;
    } catch {
      void 0;
    }
    await delay(1000);
  }
  const tail = readFileSync(logPath, "utf8").slice(-2000);
  throw new Error(`tester fixture startup failed:\n${tail}`);
}

async function stop(): Promise<void> {
  const child = worker;
  worker = undefined;
  if (child?.pid === undefined) return;
  try {
    if (process.platform === "win32")
      spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    else process.kill(-child.pid, "SIGTERM");
  } catch {
    void 0;
  }
  for (let n = 0; n < 40; n++) {
    try {
      await ready();
    } catch {
      return;
    }
    await delay(250);
  }
}

interface Reply {
  status: number;
  text: string;
  headers: Headers;
}

const send = async (
  path: string,
  init: {
    method?: string;
    form?: Record<string, string>;
    json?: unknown;
    cookie?: string;
    ip?: string;
    bearer?: string;
  } = {},
): Promise<Reply> => {
  const method =
    init.method ?? (init.form || init.json !== undefined ? "POST" : "GET");
  const headers: Record<string, string> = {
    "CF-Connecting-IP": init.ip ?? "203.0.113.10",
  };
  if (init.cookie !== undefined) headers.Cookie = init.cookie;
  if (init.bearer !== undefined)
    headers.Authorization = `Bearer ${init.bearer}`;
  if (method === "POST") headers.Origin = ORIGIN;
  if (init.form !== undefined)
    headers["Content-Type"] = "application/x-www-form-urlencoded";
  const body =
    init.form !== undefined
      ? new URLSearchParams(init.form).toString()
      : init.json === undefined
        ? undefined
        : JSON.stringify(init.json);
  const response = await fetch(`${ORIGIN}${path}`, {
    method,
    headers,
    redirect: "manual",
    ...(body === undefined ? {} : { body }),
    signal: AbortSignal.timeout(15_000),
  });
  return {
    status: response.status,
    text: await response.text(),
    headers: response.headers,
  };
};

const jsonOf = <T>(reply: Reply): T => JSON.parse(reply.text) as T;
const cookiePair = (reply: Reply): string =>
  (reply.headers.get("set-cookie") ?? "").split(";")[0]!;
const stateOf = (reply: Reply): string =>
  new URL(
    reply.headers.get("location") ?? "https://invalid.test/",
  ).searchParams.get("s") ?? "";
const inputValue = (html: string, name: string): string => {
  const match = new RegExp(`name="${name}" value="([^"]+)"`).exec(html);
  assert(match?.[1], `missing form field ${name}`);
  return match[1];
};
const resultCode = (html: string): string =>
  /<code[^>]*\bclass="result"[^>]*>([^<]+)<\/code>/.exec(html)?.[1] ?? "";
const storedOf = (shown: string): string => shown.replace(/^[^-]+-/, "work-");

async function runStep(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (error) {
    console.error(
      `FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`,
    );
    throw error;
  }
}

interface Credential {
  id: string;
  token: string;
  device: string;
  session?: string;
}

async function deviceLogin(
  device: string,
  session: string,
  code: string,
  ip: string,
): Promise<{ deviceCode: string; callback: Reply; poll: Reply }> {
  const startReply = await send(`/p/${PROJECT}/loginstart`, {
    json: { device, session },
    ip,
  });
  assert.equal(
    startReply.status,
    200,
    `loginstart status ${startReply.status}`,
  );
  const started = jsonOf<{
    ok: boolean;
    device_code: string;
    user_code: string;
    verification_uri: string;
  }>(startReply);
  assert.equal(started.ok, true);
  const page = await send(
    `${started.verification_uri}?code=${encodeURIComponent(started.user_code)}`,
    { ip },
  );
  assert.equal(page.status, 200);
  const pageCookie = cookiePair(page);
  const csrf = inputValue(page.text, "csrf");
  const preview = await send(started.verification_uri, {
    form: { csrf, code: started.user_code },
    cookie: pageCookie,
    ip,
  });
  assert.equal(preview.status, 200);
  const ticket = inputValue(preview.text, "ticket");
  const challenge = inputValue(preview.text, "challenge");
  const approve = await send(`${started.verification_uri}/approve`, {
    form: { csrf, ticket, challenge, confirm: "yes" },
    cookie: pageCookie,
    ip,
  });
  assert.equal(approve.status, 302);
  const state = stateOf(approve);
  const bind = cookiePair(approve);
  const callback = await send(
    `/callback?${new URLSearchParams({ state, code })}`,
    { cookie: bind, ip },
  );
  const poll = await send(`/p/${PROJECT}/loginpoll`, {
    json: { device_code: started.device_code },
    ip,
  });
  return { deviceCode: started.device_code, callback, poll };
}

async function main(): Promise<void> {
  try {
    await start();
    const provisioned = await send(`/p/${PROJECT}/provision`, {
      json: {},
      bearer: ADMIN_TOKEN,
    });
    assert.equal(
      provisioned.status,
      200,
      `provision failed: ${provisioned.status} ${provisioned.text}`,
    );

    let inviteSecret = "";
    let inviteId = "";
    await runStep(
      "1. owner mints invite; secret appears only in that response",
      async () => {
        const minted = await send(`/p/${PROJECT}/invites`, {
          json: {},
          bearer: ADMIN_TOKEN,
        });
        assert.equal(minted.status, 201, minted.text);
        assert.equal(minted.headers.get("cache-control"), "no-store");
        const value = jsonOf<{
          ok: boolean;
          value: { inviteId: string; url: string };
        }>(minted).value;
        inviteId = value.inviteId;
        const hashIdx = value.url.indexOf("#");
        assert(hashIdx > 0, "invite url missing fragment");
        inviteSecret = value.url.slice(hashIdx + 1);
        assert.match(inviteSecret, /^[A-Za-z0-9_-]{43}$/);
        const list = await send(`/p/${PROJECT}/invites`, {
          bearer: ADMIN_TOKEN,
        });
        assert.equal(list.status, 200);
        assert(
          !list.text.includes(inviteSecret),
          "secret leaked in invite list",
        );
        assert(
          list.text.includes(inviteId),
          "inviteId missing from invite list",
        );
      },
    );

    await runStep(
      "2. tester redeems invite; second identity cannot reuse it",
      async () => {
        const page = await send("/invite", { ip: "203.0.113.2" });
        assert.equal(page.status, 200);
        assert(page.text.includes('name="secret"'));
        const posted = await send("/invite", {
          form: { secret: inviteSecret },
          ip: "203.0.113.2",
        });
        assert.equal(posted.status, 302);
        const done = await send(
          `/callback?${new URLSearchParams({ state: stateOf(posted), code: "tester" })}`,
          { cookie: cookiePair(posted), ip: "203.0.113.2" },
        );
        assert.equal(done.status, 200);
        assert(done.text.includes("You're in"));
        assert(!done.text.includes(inviteSecret));

        const retry = await send("/invite", {
          form: { secret: inviteSecret },
          ip: "203.0.113.3",
        });
        assert.equal(retry.status, 302);
        const reused = await send(
          `/callback?${new URLSearchParams({ state: stateOf(retry), code: "second" })}`,
          { cookie: cookiePair(retry), ip: "203.0.113.3" },
        );
        assert.equal(reused.status, 403);
        assert.equal(resultCode(reused.text), "invite_refused");
        const members = await send(`/p/${PROJECT}/members`, {
          bearer: ADMIN_TOKEN,
        });
        assert.equal(members.status, 200);
        assert(members.text.includes(TESTER_SUBJECT));
        assert(!members.text.includes("user_ConformanceSecond"));
      },
    );

    let token1: Credential | undefined;
    await runStep(
      "3. tester completes device login and polling returns a device token",
      async () => {
        const login = await deviceLogin(
          "tester-laptop",
          "s1",
          "tester",
          "203.0.113.2",
        );
        assert.equal(
          login.callback.status,
          200,
          `callback ${login.callback.status} ${resultCode(login.callback.text)}`,
        );
        assert.equal(resultCode(login.callback.text), "approved");
        assert.equal(
          login.poll.status,
          200,
          `poll ${login.poll.status} ${login.poll.text}`,
        );
        const body = jsonOf<{ ok: boolean; credential?: string }>(login.poll);
        assert.equal(body.ok, true);
        assert(body.credential);
        token1 = JSON.parse(body.credential) as Credential;
        assert.match(token1.id, /^[0-9a-f]{16}$/);
        assert(token1.token.startsWith(`fct_${token1.id}.`));
      },
    );

    let issueId = "";
    await runStep(
      "4. tester creates, reads and claims an issue with that token",
      async () => {
        const created = await send(`/p/${PROJECT}/command`, {
          json: {
            requestId: "tester-create-1",
            op: "issue.create",
            input: { kind: "task", title: "Tester journey check" },
            context: { actor: { kind: "agent", id: "tester" } },
          },
          bearer: token1!.token,
        });
        assert.equal(created.status, 200, created.text);
        const createdBody = jsonOf<{ ok: boolean; result: { id: string } }>(
          created,
        );
        assert.equal(createdBody.ok, true);
        issueId = createdBody.result.id;
        const shown = await send(`/p/${PROJECT}/command`, {
          json: {
            requestId: "tester-show-1",
            op: "issue.show",
            input: { id: issueId },
            context: { actor: { kind: "agent", id: "tester" } },
          },
          bearer: token1!.token,
        });
        assert.equal(shown.status, 200, shown.text);
        assert.equal(
          jsonOf<{ ok: boolean; result: { id: string } }>(shown).result.id,
          issueId,
        );
        const claimed = await send(`/p/${PROJECT}/command`, {
          json: {
            requestId: "tester-claim-1",
            op: "issue.claim",
            input: { id: issueId, ttlSeconds: 600 },
            context: {
              actor: { kind: "agent", id: "tester" },
              session: { id: "s1" },
            },
          },
          bearer: token1!.token,
        });
        assert.equal(claimed.status, 200, claimed.text);
        assert.equal(jsonOf<{ ok: boolean }>(claimed).ok, true);
      },
    );

    let testerSession = "";
    await runStep(
      "5. tester sees devices on /portal and revokes a device there",
      async () => {
        const secondLogin = await deviceLogin(
          "tester-phone",
          "s2",
          "tester",
          "203.0.113.2",
        );
        assert.equal(secondLogin.callback.status, 200);
        const token2 = JSON.parse(
          jsonOf<{ ok: boolean; credential: string }>(secondLogin.poll)
            .credential,
        ) as Credential;
        const startLogin = await send("/login", {
          form: {},
          ip: "203.0.113.2",
        });
        assert.equal(startLogin.status, 302);
        const loginDone = await send(
          `/callback?${new URLSearchParams({ state: stateOf(startLogin), code: "tester" })}`,
          { cookie: cookiePair(startLogin), ip: "203.0.113.2" },
        );
        assert.equal(loginDone.status, 303);
        testerSession = cookiePair(loginDone);
        const portal = await send("/portal", {
          cookie: testerSession,
          ip: "203.0.113.2",
        });
        assert.equal(portal.status, 200);
        assert(portal.text.includes(token1!.id));
        assert(portal.text.includes(token2.id));
        const revoked = await send("/portal/revoke", {
          form: { id: token2.id, project: PROJECT, confirm: "yes" },
          cookie: testerSession,
          ip: "203.0.113.2",
        });
        assert.equal(revoked.status, 303);
        const after = await send("/portal", {
          cookie: testerSession,
          ip: "203.0.113.2",
        });
        assert.equal(after.status, 200);
        assert(after.text.includes(token1!.id));
        assert(!after.text.includes(token2.id));
        const refused = await send(`/p/${PROJECT}/command`, {
          json: {
            requestId: "tester-revoked-phone",
            op: "issue.show",
            input: { id: issueId },
            context: { actor: { kind: "agent", id: "tester" } },
          },
          bearer: token2.token,
        });
        assert.equal(refused.status, 401);
      },
    );

    await runStep(
      "6. owner revokes tester; token, new approval, portal read refused and claim released",
      async () => {
        interface HolderLease {
          subject: string;
          generation: number;
          releasedAt?: string;
          holder: { session: { id: string; device?: string } };
        }
        const subject = `issue:${storedOf(issueId)}`;
        const ownerDevice = await send(`/p/${PROJECT}/devices`, {
          json: { device: "owner-check", session: "owner-s", ttlMs: 3_600_000 },
          bearer: ADMIN_TOKEN,
        });
        assert.equal(ownerDevice.status, 200);
        const ownerToken = jsonOf<{ value: { token: string } }>(ownerDevice)
          .value.token;
        const beforeHolder = await send(
          `/p/${PROJECT}/holder?subject=${encodeURIComponent(subject)}`,
          { bearer: ownerToken },
        );
        assert.equal(beforeHolder.status, 200, beforeHolder.text);
        const beforeBody = jsonOf<{
          ok: boolean;
          value: HolderLease | null;
        }>(beforeHolder);
        assert.equal(beforeBody.ok, true, beforeHolder.text);
        assert(beforeBody.value !== null, beforeHolder.text);
        assert.equal(beforeBody.value.subject, subject, beforeHolder.text);
        assert.equal(
          beforeBody.value.holder.session.device,
          token1!.device,
          beforeHolder.text,
        );
        assert.equal(beforeBody.value.releasedAt, undefined, beforeHolder.text);
        const revoked = await send(`/p/${PROJECT}/members/revoke`, {
          json: { issuer: ISSUER, subject: TESTER_SUBJECT },
          bearer: ADMIN_TOKEN,
        });
        assert.equal(revoked.status, 200, revoked.text);
        const body = jsonOf<{
          ok: boolean;
          value: { devices: { ok: boolean; value?: { revoked?: string[] } } };
        }>(revoked);
        assert.equal(body.value.devices.ok, true, revoked.text);
        assert(body.value.devices.value?.revoked?.includes(token1!.id));
        const tokenCheck = await send(`/p/${PROJECT}/command`, {
          json: {
            requestId: "tester-after-revoke",
            op: "issue.show",
            input: { id: issueId },
            context: { actor: { kind: "agent", id: "tester" } },
          },
          bearer: token1!.token,
        });
        assert.equal(tokenCheck.status, 401);
        const reapprove = await deviceLogin(
          "tester-new",
          "s3",
          "tester",
          "203.0.113.2",
        );
        assert.equal(reapprove.callback.status, 403);
        assert.equal(resultCode(reapprove.callback.text), "AUTH_FORBIDDEN");
        assert.equal(jsonOf<{ ok: boolean }>(reapprove.poll).ok, false);
        const portal = await send("/portal", {
          cookie: testerSession,
          ip: "203.0.113.2",
        });
        assert.equal(portal.status, 403);
        const holder = await send(
          `/p/${PROJECT}/holder?subject=${encodeURIComponent(subject)}`,
          { bearer: ownerToken },
        );
        assert.equal(holder.status, 200, holder.text);
        const holderBody = jsonOf<{
          ok: boolean;
          value: HolderLease | null;
        }>(holder);
        assert.equal(holderBody.ok, true, holder.text);
        assert(holderBody.value !== null, holder.text);
        assert.equal(holderBody.value.subject, subject, holder.text);
        assert.equal(
          holderBody.value.generation,
          beforeBody.value.generation,
          holder.text,
        );
        assert.equal(
          holderBody.value.holder.session.device,
          token1!.device,
          holder.text,
        );
        const { releasedAt } = holderBody.value;
        assert(typeof releasedAt === "string", holder.text);
        assert.equal(Number.isNaN(Date.parse(releasedAt)), false, holder.text);
      },
    );

    await runStep(
      "7. uninvited signed-in person cannot approve a device or read the project",
      async () => {
        const login = await deviceLogin(
          "stranger-laptop",
          "sx",
          "stranger",
          "203.0.113.4",
        );
        assert.equal(login.callback.status, 403);
        assert.equal(resultCode(login.callback.text), "AUTH_FORBIDDEN");
        assert.equal(jsonOf<{ ok: boolean }>(login.poll).ok, false);
        const startLogin = await send("/login", {
          form: {},
          ip: "203.0.113.4",
        });
        assert.equal(startLogin.status, 302);
        const loginDone = await send(
          `/callback?${new URLSearchParams({ state: stateOf(startLogin), code: "stranger" })}`,
          { cookie: cookiePair(startLogin), ip: "203.0.113.4" },
        );
        assert.equal(loginDone.status, 303);
        const portal = await send("/portal", {
          cookie: cookiePair(loginDone),
          ip: "203.0.113.4",
        });
        assert.equal(portal.status, 403);
        const deniedRead = await send(`/p/${PROJECT}/command`, {
          json: {
            requestId: "stranger-read",
            op: "issue.show",
            input: { id: issueId },
            context: { actor: { kind: "agent", id: "stranger" } },
          },
          ip: "203.0.113.4",
        });
        assert.equal(deniedRead.status, 401);
      },
    );
  } finally {
    await stop();
    if (TEMP_OWNED) {
      try {
        rmSync(OWNED_DIR, { recursive: true, force: true });
      } catch {
        void 0;
      }
    }
  }
}

await main();
