import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { hasSecretPattern } from "../../src/contract/errors.ts";
import { HOST_KEY_PREFIX } from "../../src/contract/ids.ts";
import { ok } from "./mcp-wire.ts";

export const hub = fileURLToPath(new URL("../../", import.meta.url));
export const bin = join(hub, "bin", "forge-hub.mjs");
export const key = HOST_KEY_PREFIX + "a".repeat(43);
export const session = { session_id: "hook-fixture", source: "startup" };
export const base = { host: "claude", hostSessionId: session.session_id };
export const silence = { status: 0, stdout: "", stderr: "" };
export const deny = (stderr: string) => ({ ...silence, status: 2, stderr });
const stdout = (text: string) => ({ ...silence, stdout: text + "\n" });
export const info = (code: string) => stdout("Forge hub unavailable: " + code);
export const unconfirmed = (code: string) =>
  deny(
    `Forge hub could not confirm this session (${code}). Read tools inside the working directory still work.\n`,
  );
export const replyOnly = deny(
  "Forge reply-only mode: this session read a message from someone other than its owner. Reply through forge-hub, or ask your owner to approve the work.\n",
);
export const idNeeded = (id: string) =>
  deny(`Forge hub: pass sessionId ${id} for this session.\n`);
export const guard = (
  cwd: string,
  tool_name = "Write",
  tool_input: unknown = {},
) => ({ session_id: session.session_id, cwd, tool_name, tool_input });
export const registered = {
  sessionId: "ses_a",
  mode: "normal",
  unread: 2,
  unreadFromOthers: 1,
};
export const banner = (mode = "normal") =>
  stdout(
    `Forge hub session ses_a (${mode}). 2 unread, 1 not from you. Call forge-hub hello with sessionId ses_a and the intended projectId before inbox or wait.`,
  );
export const answer = (route = "mode", value: unknown = registered) =>
  Response.json(ok("hub.hook-" + route, value));
export const preload = (source: string) => [
  "--import",
  "data:text/javascript;base64," + Buffer.from(source).toString("base64"),
];

export async function child(
  args: string[],
  input = "",
  env: NodeJS.ProcessEnv = {},
) {
  const node = Bun.which("node");
  if (!node) throw new Error("Selected Node is unavailable");
  const keys =
    "PATH Path SystemRoot SystemDrive WINDIR ComSpec TMP TEMP TMPDIR";
  const inherited = Object.fromEntries(
    keys.split(" ").map((name) => [name, process.env[name]]),
  );
  const childEnv = { ...inherited, ...env };
  const options = { env: childEnv, timeout: 15_000, windowsHide: true };
  const proc = spawn(node, args, options);
  const closed = once(proc, "close");
  const stderr = text(proc.stderr);
  proc.stdin.on("error", () => undefined);
  proc.stdin.end(input);
  const [stdout, errors] = await Promise.all([
    text(proc.stdout),
    stderr,
    closed,
  ] as const);
  if (hasSecretPattern(stdout + errors))
    throw new Error("Credential appeared in child output");
  return { status: proc.exitCode ?? -1, stdout, stderr: errors };
}

type Hook = "session-start" | "pre-tool";
export function hook(
  name: Hook,
  event: unknown,
  env: NodeJS.ProcessEnv = {},
  flags: string[] = [],
  root = hub,
) {
  const script = join(root, "bin", name + ".mjs");
  const missing = { ...silence, status: -1, stderr: "launcher unavailable" };
  if (!existsSync(script)) return Promise.resolve(missing);
  const input = typeof event === "string" ? event : JSON.stringify(event);
  return child([...flags, script], input, env);
}

export function loopback(
  fetch: (req: Request) => Response | Promise<Response>,
) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
  return { url: server.url.origin, close: () => server.stop(true) };
}

export const hookEnv = (url: string, path: string) => ({
  FORGE_HUB_URL: url,
  FORGE_HUB_HOST_KEY_FILE: path,
});
export const cli = (config: string) => (args: string[], input?: string) =>
  child([bin, ...args, "--config", config], input);

type Outcome = Awaited<ReturnType<typeof hook>>;
async function fixture(name: Hook, root: string) {
  const path = join(root, "host");
  await writeFile(path, key + "\n", { mode: 0o600 });
  const seen: unknown[] = [];
  const respond = (_req: Request): Response | Promise<Response> => answer();
  const f = { respond };
  const server = loopback(async (req) => {
    const authorized = req.headers.get("authorization") === "Bearer " + key;
    const body: unknown = await req.json();
    seen.push([
      new URL(req.url).pathname,
      req.method,
      req.headers.get("content-type"),
      authorized,
      body,
    ]);
    return f.respond(req);
  });
  const env = hookEnv(server.url, path);
  const check = async (
    event: unknown,
    expected: Outcome,
    overrides = {},
    flags: string[] = [],
  ) => {
    const config = { ...env, ...overrides };
    const actual = await hook(name, event, config, flags);
    expect(actual).toEqual(expected);
  };
  async function held(event: unknown, expected: Outcome) {
    const response = Promise.withResolvers<Response>();
    f.respond = () => response.promise;
    try {
      await check(event, expected);
    } finally {
      response.resolve(new Response());
    }
  }
  const route = name === "pre-tool" ? "/hook/mode" : "/hook/session";
  const ledger = (bodies: unknown[], path = route) => {
    const expected = bodies.map((body) => [
      path,
      "POST",
      "application/json",
      true,
      body,
    ]);
    expect(seen.splice(0)).toEqual(expected);
  };
  const modes = (count: number) => ledger(Array<unknown>(count).fill(base));
  return Object.assign(f, { root, ...server, check, held, ledger, modes });
}

type HookFixture = Awaited<ReturnType<typeof fixture>>;
export async function inTemp<T>(run: (root: string) => Promise<T>) {
  const root = await mkdtemp(join(tmpdir(), "forge-h23-"));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export function hookTests(hook: Hook) {
  return (
    name: string,
    run: (f: HookFixture) => Promise<void>,
    skip = false,
  ) => {
    const withFixture = () =>
      inTemp(async (root) => {
        const f = await fixture(hook, root);
        try {
          await run(f);
        } finally {
          await f.close();
        }
      });
    return test.skipIf(skip)(name, withFixture, 30_000);
  };
}
