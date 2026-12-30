import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export interface Reply {
  status: number;
  text: string;
  headers: Headers;
}

export const send = async (
  origin: string,
  path: string,
  init: {
    method?: string;
    form?: Record<string, string>;
    json?: unknown;
    cookie?: string;
    ip?: string;
    bearer?: string;
    raw?: string;
  } = {},
): Promise<Reply> => {
  const method =
    init.method ??
    (init.form || init.json !== undefined || init.raw !== undefined
      ? "POST"
      : "GET");
  const headers: Record<string, string> = {
    "CF-Connecting-IP": init.ip ?? "203.0.113.10",
  };
  if (init.cookie !== undefined) headers.Cookie = init.cookie;
  if (init.bearer !== undefined)
    headers.Authorization = `Bearer ${init.bearer}`;
  if (method === "POST") headers.Origin = origin;
  if (init.form !== undefined)
    headers["Content-Type"] = "application/x-www-form-urlencoded";
  if (init.raw !== undefined) headers["Content-Type"] = "application/json";
  const body =
    init.raw !== undefined
      ? init.raw
      : init.form !== undefined
        ? new URLSearchParams(init.form).toString()
        : init.json === undefined
          ? undefined
          : JSON.stringify(init.json);
  const response = await fetch(`${origin}${path}`, {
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

export const jsonOf = <T>(reply: Reply): T => JSON.parse(reply.text) as T;
export const cookiePair = (reply: Reply): string =>
  (reply.headers.get("set-cookie") ?? "").split(";")[0]!;
export const stateOf = (reply: Reply): string =>
  new URL(
    reply.headers.get("location") ?? "https://invalid.test/",
  ).searchParams.get("s") ?? "";
export const inputValue = (html: string, name: string): string => {
  const match = new RegExp(`name="${name}" value="([^"]+)"`).exec(html);
  assert(match?.[1], `missing form field ${name}`);
  return match[1];
};
export const resultCode = (html: string): string =>
  /<code[^>]*\bclass="result"[^>]*>([^<]+)<\/code>/.exec(html)?.[1] ?? "";
export const storedOf = (shown: string): string =>
  shown.replace(/^[^-]+-/, "work-");

export interface WorkerOptions {
  readonly origin: string;
  readonly config: string;
  readonly wrangler?: string;
  readonly vars: Readonly<Record<string, string>>;
  readonly stateDir: string;
  readonly logName?: string;
  readonly readyPath?: string;
  readonly attempts?: number;
  readonly tls?: { key: string; cert: string };
}

function killWorkerTree(worker: ChildProcess | undefined): void {
  if (worker?.pid === undefined) return;
  try {
    if (process.platform === "win32")
      spawn("taskkill", ["/PID", String(worker.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    else process.kill(-worker.pid, "SIGTERM");
  } catch {
    void 0;
  }
}

export async function startWorker(
  options: WorkerOptions,
): Promise<ChildProcess> {
  const readyPath = options.readyPath ?? "/fixture/ready";
  const ready = () =>
    fetch(`${options.origin}${readyPath}`, {
      signal: AbortSignal.timeout(1000),
    });
  mkdirSync(options.stateDir, { recursive: true });
  const logPath = join(options.stateDir, options.logName ?? "wrangler.log");
  const log = openSync(logPath, "w");
  const args = options.wrangler ? [options.wrangler] : ["x", "wrangler"];
  args.push("dev", "--local", "--config", options.config);
  if (options.tls)
    args.push(
      "--local-protocol",
      "https",
      "--https-key-path",
      options.tls.key,
      "--https-cert-path",
      options.tls.cert,
    );
  if (options.tls) {
    const file = join(options.stateDir, "tester.env");
    writeFileSync(
      file,
      Object.entries(options.vars)
        .map(([key, value]) => key + "=" + JSON.stringify(value))
        .join("\n"),
      { mode: 0o600 },
    );
    args.push("--env-file", file, "--log-level", "error");
  } else {
    for (const [key, value] of Object.entries(options.vars))
      args.push("--var", `${key}:${value}`);
  }
  args.push("--persist-to", join(options.stateDir, "state"));
  const worker = spawn(options.wrangler ? process.execPath : "bun", args, {
    detached: process.platform !== "win32",
    stdio: ["ignore", log, log],
    windowsHide: true,
  });
  closeSync(log);
  const attempts = options.attempts ?? 60;
  let exitedAt = -1;
  for (let n = 0; n < attempts; n++) {
    try {
      if ((await ready()).ok) return worker;
    } catch {
      void 0;
    }
    if (worker.exitCode !== null) {
      if (exitedAt === -1) exitedAt = n;
      else if (n - exitedAt > 15) break;
    }
    await delay(1000);
  }
  killWorkerTree(worker);
  for (let n = 0; n < 40; n++) {
    if (worker.exitCode !== null || worker.signalCode !== null) break;
    await delay(250);
  }
  const tail = readFileSync(logPath, "utf8").slice(-2000);
  throw new Error(`tester fixture startup failed:\n${tail}`);
}

function sweepPortListeners(origin: string): void {
  if (process.platform !== "win32") return;
  const port = new URL(origin).port;
  const found = spawn("netstat", ["-ano"], { windowsHide: true });
  let out = "";
  found.stdout?.on("data", (chunk: Buffer) => {
    out += chunk.toString("utf8");
  });
  found.on("close", () => {
    for (const line of out.split(/\r?\n/)) {
      const fields = line.trim().split(/\s+/);
      if (
        fields.length >= 5 &&
        fields[1]?.endsWith(`:${port}`) &&
        fields[3] === "LISTENING"
      )
        spawn("taskkill", ["/PID", fields[4]!, "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
    }
  });
}

export async function stopWorker(
  worker: ChildProcess | undefined,
  origin: string,
  readyPath = "/fixture/ready",
): Promise<void> {
  killWorkerTree(worker);
  for (let n = 0; n < 40; n++) {
    try {
      await fetch(`${origin}${readyPath}`, {
        signal: AbortSignal.timeout(1000),
      });
      if (n % 8 === 7) sweepPortListeners(origin);
    } catch {
      return;
    }
    await delay(250);
  }
  sweepPortListeners(origin);
}

export async function removeDir(path: string): Promise<void> {
  for (let n = 0; n < 20; n++) {
    try {
      rmSync(path, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EBUSY" && code !== "EPERM" && code !== "ENOTEMPTY")
        throw error;
      await delay(500);
    }
  }
}

export interface DeviceLoginResult {
  deviceCode: string;
  userCode: string;
  callback: Reply;
  poll: Reply;
}

export async function deviceLogin(
  origin: string,
  project: string,
  device: string,
  session: string,
  code: string,
  ip: string,
): Promise<DeviceLoginResult> {
  const startReply = await send(origin, `/p/${project}/loginstart`, {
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
    origin,
    `${started.verification_uri}?code=${encodeURIComponent(started.user_code)}`,
    { ip },
  );
  assert.equal(page.status, 200);
  const pageCookie = cookiePair(page);
  const csrf = inputValue(page.text, "csrf");
  const preview = await send(origin, started.verification_uri, {
    form: { csrf, code: started.user_code },
    cookie: pageCookie,
    ip,
  });
  assert.equal(preview.status, 200);
  const ticket = inputValue(preview.text, "ticket");
  const challenge = inputValue(preview.text, "challenge");
  const approve = await send(origin, `${started.verification_uri}/approve`, {
    form: { csrf, ticket, challenge, confirm: "yes" },
    cookie: pageCookie,
    ip,
  });
  assert.equal(approve.status, 302);
  const state = stateOf(approve);
  const bind = cookiePair(approve);
  const callback = await send(
    origin,
    `/callback?${new URLSearchParams({ state, code })}`,
    { cookie: bind, ip },
  );
  const poll = await send(origin, `/p/${project}/loginpoll`, {
    json: { device_code: started.device_code },
    ip,
  });
  return {
    deviceCode: started.device_code,
    userCode: started.user_code,
    callback,
    poll,
  };
}

export async function provision(
  origin: string,
  project: string,
  adminToken: string,
): Promise<void> {
  const reply = await send(origin, `/p/${project}/provision`, {
    json: {},
    bearer: adminToken,
  });
  assert.equal(
    reply.status,
    200,
    `provision ${project} failed: ${reply.status} ${reply.text}`,
  );
}

export async function mintInvite(
  origin: string,
  project: string,
  adminToken: string,
): Promise<{ inviteId: string; secret: string }> {
  const minted = await send(origin, `/p/${project}/invites`, {
    json: {},
    bearer: adminToken,
  });
  assert.equal(minted.status, 201, minted.text);
  const value = jsonOf<{
    ok: boolean;
    value: { inviteId: string; url: string };
  }>(minted).value;
  const hashIdx = value.url.indexOf("#");
  assert(hashIdx > 0, "invite url missing fragment");
  return { inviteId: value.inviteId, secret: value.url.slice(hashIdx + 1) };
}

export async function redeemInvite(
  origin: string,
  secret: string,
  code: string,
  ip: string,
): Promise<Reply> {
  const posted = await send(origin, "/invite", {
    form: { secret },
    ip,
  });
  assert.equal(posted.status, 302, `invite post ${posted.status}`);
  const done = await send(
    origin,
    `/callback?${new URLSearchParams({ state: stateOf(posted), code })}`,
    { cookie: cookiePair(posted), ip },
  );
  return done;
}
