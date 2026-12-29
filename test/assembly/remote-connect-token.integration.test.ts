import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { freePort } from "../serve/support.ts";
import { commandReply } from "./command-reply.fixture.ts";
import { spawnCapture } from "../spawn-capture.ts";
import { DAY, PROJECT_ID } from "./cloud-fixture.ts";
import { until } from "./remote-ssh-host.fixture.ts";

setDefaultTimeout(60_000);

const bin = resolve(import.meta.dirname, "../../dist/bin/forge.js");
const project = "loopback";
const HOUR = 3_600_000;

function profile(dir: string, name: string, blocks: string[]) {
  const cwd = join(dir, name);
  const home = join(dir, name + "-home");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(join(cwd, ".forge"), { recursive: true });
  writeFileSync(
    join(cwd, ".forge", "config.yaml"),
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: Object.fromEntries(
        blocks.map((b) => [b, { source: { builtin: "forge/" + b } }]),
      ),
    }),
  );
  writeFileSync(
    join(cwd, ".forge", "project.json"),
    JSON.stringify({ schema: 1, id: PROJECT_ID }),
  );
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: home,
    USERPROFILE: join(dir, name + "-profile"),
    XDG_CONFIG_HOME: join(dir, name + "-config"),
    FORGE_HOME: join(dir, name + "-forge"),
    FORGE_DEVICE_ROOT: join(dir, name + "-device"),
    FORGE_DEVICE_ID: name,
    FORGE_SESSION: name,
    FORGE_DAEMON: "0",
    FORGE_CLOUD_REPLY_REFRESH_DISABLE: "1",
  };
  async function run(args: string[], input?: string) {
    const out = await spawnCapture("node", [bin, ...args], {
      cwd,
      env,
      ...(input === undefined ? {} : { input }),
    });
    return commandReply(args, out);
  }
  async function call(args: string[], input?: string) {
    const reply = await run(args, input);
    if (!reply.ok)
      throw new Error(
        args.slice(0, 2).join(" ") + " failed: " + reply.error.code,
      );
    return reply.result as Record<string, unknown>;
  }
  return {
    cwd,
    env,
    home,
    run,
    call,
    issue: (verb: string, input: object = {}) =>
      call(["issue", verb, "--input", JSON.stringify(input)]),
  };
}

let dir: string;
let origin: string;
let host: ChildProcess | undefined;
let admin: (...args: string[]) => Promise<Record<string, unknown>>;

async function stopServer() {
  if (!host || host.exitCode !== null || host.signalCode !== null) return;
  const exited = once(host, "close");
  host.kill("SIGKILL");
  await exited;
}

async function startServer(h: Client) {
  host = spawn(
    "node",
    [
      ...[bin, "serve", "start", "--data-dir", join(dir, "data")],
      ...["--port", new URL(origin).port],
    ],
    { cwd: h.cwd, env: h.env, stdio: "ignore", windowsHide: true },
  );
  await until("serve health", () =>
    fetch(`${origin}/healthz`, { signal: AbortSignal.timeout(500) }).then(
      (r) => r.ok,
      () => false,
    ),
  );
}

type Client = ReturnType<typeof profile>;
let server: Client;
const client = (name: string) => profile(dir, name, ["work", "cloud"]);

async function mint(c: Client, ttlMs: number, into = project) {
  const minted = await admin(
    ...["device", "mint", "--project", into],
    ...["--device", c.env.FORGE_DEVICE_ID, "--session", c.env.FORGE_SESSION],
    ...["--ttl-ms", String(ttlMs)],
  );
  return {
    id: String(minted["id"]),
    token: String(minted["token"]),
    expiresAt: Number(minted["expiresAt"]),
  };
}

const connect = (c: Client, token: string) =>
  c.run(
    ["remote", "connect", origin, "--token-stdin", "--project", project],
    token,
  );

const credentials = (c: Client) =>
  join(c.env.FORGE_DEVICE_ROOT, "cloud", "credentials.json");

function saved(c: Client): string[] {
  const cloud = join(c.env.FORGE_DEVICE_ROOT, "cloud");
  return [
    ...(existsSync(cloud) ? readdirSync(cloud) : []).filter((name) =>
      /^(credentials|remote-tunnel)/.test(name),
    ),
    ...readdirSync(join(c.cwd, ".forge")).filter((name) =>
      ["local.json", "cloud.json"].includes(name),
    ),
  ];
}

beforeAll(async () => {
  dir = mkdtempSync(join(homedir(), "forge-connect-"));
  origin = `http://127.0.0.1:${await freePort()}`;
  server = profile(dir, "host", ["serve"]);
  admin = (...args) =>
    server.call(["serve", ...args, "--data-dir", join(dir, "data")]);
  await admin("init");
  await admin("register", "--project", project);
  await admin("register", "--project", "elsewhere");
  await startServer(server);
});

afterAll(async () => {
  await stopServer();
  rmSync(dir, { recursive: true, force: true });
});

const refusals: Record<string, (c: Client) => Promise<string>> = {
  AUTH_INVALID: async (c) => (await mint(c, HOUR, "elsewhere")).token,
  AUTH_EXPIRED: async (c) => {
    const { token, expiresAt } = await mint(c, 1);
    await until("token expiry", () => Date.now() > expiresAt);
    return token;
  },
  AUTH_REVOKED: async (c) => {
    const { id, token } = await mint(c, HOUR);
    await admin("device", "revoke", "--project", project, "--id", id);
    return token;
  },
};
for (const [code, unusable] of Object.entries(refusals))
  test(`connect refuses a token the server answers with ${code} and saves nothing`, async () => {
    const c = client(code.toLowerCase().replace("_", "-"));
    const reply = await connect(c, await unusable(c));
    expect(reply.ok ? "connected" : reply.error.code).toBe(code);
    expect(JSON.stringify(reply).includes("fct_")).toBe(false);
    expect(saved(c)).toEqual([]);
  });

test("a login saved with an invented expiry still works, and connecting again clears it", async () => {
  const c = client("earlier");
  const { token } = await mint(c, HOUR);
  expect((await connect(c, token)).ok).toBe(true);
  const file = JSON.parse(readFileSync(credentials(c), "utf8")) as {
    entries: Record<string, { expiresAt: string }>;
  };
  const invented = new Date(Date.now() + 90 * DAY).toISOString();
  for (const entry of Object.values(file.entries)) entry.expiresAt = invented;
  writeFileSync(credentials(c), `${JSON.stringify(file, null, 2)}\n`);
  expect(await c.issue("list")).toMatchObject({ items: [] });
  expect(await c.call(["remote", "status"])).toMatchObject({
    status: "configured",
    expiresAt: invented,
  });
  expect((await connect(c, token)).ok).toBe(true);
  expect(await c.call(["remote", "status"])).not.toHaveProperty("expiresAt");
  expect(await c.issue("create", { title: "Written" })).toHaveProperty("id");
});

test("a 25-second token connects to an empty project with no expiry shown, and status with the server stopped claims no connection", async () => {
  const c = client("brief");
  const { token } = await mint(c, 25_000);
  const reply = await connect(c, token);
  expect(reply.ok ? "connected" : reply.error.code).toBe("connected");
  expect(reply.ok && reply.result).not.toHaveProperty("expiresAt");
  await stopServer();
  try {
    const status = await c.call(["remote", "status"]);
    expect(status).toMatchObject({ status: "configured", origin, project });
    expect(status).not.toHaveProperty("expiresAt");
    expect(status["message"]).toContain("did not contact the server");
    expect(status["message"]).toContain("forge issue list");
    const read = await c.run(["issue", "list"]);
    expect(read.ok ? "answered" : read.error.code).toBe("UNAVAILABLE");
  } finally {
    await startServer(server);
  }
});
