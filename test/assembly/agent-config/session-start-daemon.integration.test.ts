import { afterEach, expect, test } from "bun:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { approvalReply } from "../../fixtures/owner-approval.mjs";

type Protocol = typeof import("../../../src/assembly/daemon-protocol.ts");
type Server = typeof import("../../../src/assembly/daemon-server.ts");
type Engine = typeof import("../../../src/assembly/engine.ts");
type Files = typeof import("../../../src/assembly/daemon-files.ts");
type EngineCall = import("../../../src/assembly/engine.ts").EngineCall;
type HookReply = {
  readonly ok: boolean;
  readonly result: { readonly decision: string; readonly message: string };
};

const built = (path: string) =>
  new URL(`../../../dist/src/assembly/${path}`, import.meta.url).href;
const protocol = (await import(built("daemon-protocol.js"))) as Protocol;
const { publishDaemonKey, startDaemonServer } = (await import(
  built("daemon-server.js")
)) as Server;
const { createForgeEngine } = (await import(built("engine.js"))) as Engine;
const { daemonLaunchMarkerPath } = (await import(
  built("daemon-files.js")
)) as Files;

const node = Bun.which("node");
if (!node) throw new Error("Node runtime required");
const bin = resolve(import.meta.dirname, "../../../dist/bin/forge.js");
const shortRoot =
  process.platform === "win32" ? tmpdir() : realpathSync("/tmp");
const parseReply = (stdout: string): HookReply =>
  JSON.parse(stdout) as HookReply;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function hookEnv(
  base: string,
  device: string,
  home: string,
  extra: Readonly<Record<string, string>> = {},
) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env))
    if (v !== undefined) env[k] = v;
  delete env.FORGE_DAEMON;
  return Object.assign(
    env,
    {
      HOME: home,
      USERPROFILE: home,
      FORGE_HOME: join(base, "f"),
      FORGE_DEVICE_ROOT: device,
      FORGE_SESSION: "",
      FORGE_HARNESS: "",
      CLAUDE_CODE_SESSION_ID: "",
      CODEX_SESSION_ID: "",
      CODEX_THREAD_ID: "",
    },
    extra,
  );
}

async function runForge(
  cwd: string,
  args: readonly string[],
  env: Record<string, string>,
  stdin?: string,
) {
  const child = Bun.spawn([node!, bin, ...args], {
    cwd,
    env,
    stdin: stdin === undefined ? "ignore" : Buffer.from(stdin),
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
}

function readStamps(device: string, root: string, session: string) {
  const base = join(
    device,
    "orientation",
    createHash("sha256")
      .update(JSON.stringify([root, session]))
      .digest("hex"),
  );
  const read = (p: string) =>
    existsSync(p) ? readFileSync(p, "utf8") : undefined;
  return {
    ready: read(base),
    preflight: read(base + ".preflight"),
    decisions: read(base + ".decisions"),
  };
}

async function createFixture() {
  const base = realpathSync.native(mkdtempSync(join(shortRoot, "ssd-")));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "r");
  const device = join(base, "d");
  const home = join(base, "h");
  mkdirSync(join(root, ".forge"), { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(root, ".forge", "project.json"),
    JSON.stringify({ schema: 1, id: randomUUID(), name: "daemon-hook-proj" }),
  );
  writeFileSync(
    join(root, ".forge", "config.yaml"),
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: {
        "agent-config": { source: { builtin: "forge/agent-config" } },
        work: {
          source: { builtin: "forge/work" },
          config: { idPrefix: "demo" },
        },
        memory: {
          source: { builtin: "forge/memory" },
          config: { decisions: { idPattern: "D-NNN" } },
        },
      },
    }),
  );
  const setupEnv = hookEnv(base, device, home, {
    FORGE_DAEMON: "0",
    FORGE_SESSION: "setup",
  });
  const run = async (args: readonly string[], expectOk = true) => {
    const out = await runForge(root, args, setupEnv);
    if (expectOk) expect(out.exitCode, out.stderr + out.stdout).toBe(0);
    return JSON.parse(out.stdout) as {
      ok: boolean;
      result: unknown;
      error?: { code: string; message?: string };
    };
  };
  await run([
    "memory",
    "add",
    "--input",
    JSON.stringify({ text: "test device", level: "device" }),
    "--json",
  ]);
  const firstId = (
    (
      await run([
        "issue",
        "create",
        "--input",
        JSON.stringify({ title: "First ready issue" }),
        "--json",
      ])
    ).result as { id: string }
  ).id;
  await run([
    "issue",
    "create",
    "--input",
    JSON.stringify({ title: "Second ready issue" }),
    "--json",
  ]);
  const dec = (
    await run([
      "decision",
      "propose",
      "--input",
      JSON.stringify({
        title: "Keep hooks fast",
        text: "Reuse running daemon",
      }),
      "--json",
    ])
  ).result as {
    id: string;
    revision: number;
  };
  const claim = { by: "owner", quote: "yes" };
  const challenge = await run(
    [
      "decision",
      "adopt",
      "--input",
      JSON.stringify({
        id: dec.id,
        expectRevision: dec.revision,
        approval: claim,
      }),
      "--json",
    ],
    false,
  );
  const approval = approvalReply(
    challenge,
    { harness: "fixture", thread: "fixture" },
    claim.quote,
  );
  await run([
    "decision",
    "adopt",
    "--input",
    JSON.stringify({ id: dec.id, expectRevision: dec.revision, approval }),
    "--json",
  ]);
  const start = (
    session: string,
    extra: Readonly<Record<string, string>> = {},
  ) =>
    runForge(
      root,
      ["--hook", "hook.session-start"],
      hookEnv(base, device, home, { FORGE_SESSION: session, ...extra }),
      JSON.stringify({ cwd: root, session_id: session }),
    );
  return { base, root, device, home, firstId, start };
}

test("integration: session-start reuses an already-running daemon with identical output, stamps, and session identity", async () => {
  const { base, root, device, home, firstId, start } = await createFixture();
  const key = randomBytes(32);
  const { address, keyPath } = protocol.daemonEndpoint(device);
  const engine = createForgeEngine();
  const calls: EngineCall[] = [];
  const server = await startDaemonServer({
    address,
    key,
    engine: {
      run(call) {
        calls.push(call);
        return engine.run(call);
      },
    },
    onIdle: () => undefined,
  });
  publishDaemonKey(keyPath, key);
  cleanups.push(async () => {
    await server.close();
    await engine.close();
  });

  const warm = await start("sess-unclaimed");
  expect(warm.exitCode, warm.stderr + warm.stdout).toBe(0);
  const warmReply = parseReply(warm.stdout);
  expect(warmReply.ok).toBe(true);
  const warmStamps = readStamps(device, root, "sess-unclaimed");
  expect(warmStamps.ready).toBe("ready");
  expect(warmStamps.preflight).toBeDefined();
  expect(warmStamps.decisions).toBeDefined();
  expect(calls.length).toBeGreaterThanOrEqual(5);
  for (const call of calls) {
    expect(call.cwd).toBe(root);
    expect(call.env.FORGE_SESSION).toBe("sess-unclaimed");
    expect(call.env.FORGE_DAEMON).toBe("existing");
  }
  const argvs = calls.map((c) => c.argv.join(" "));
  expect(argvs).toContain("--help --json");
  expect(argvs).toContain("issue list --status open --limit 1000 --json");
  expect(argvs).toContain("issue ready --limit 5 --json");

  calls.length = 0;
  const cold = await start("sess-unclaimed", { FORGE_DAEMON: "0" });
  expect(cold.exitCode, cold.stderr + cold.stdout).toBe(0);
  expect(calls.length).toBe(0);
  expect(warmReply.result).toEqual(parseReply(cold.stdout).result);
  expect(readStamps(device, root, "sess-unclaimed")).toEqual(warmStamps);

  const claimed = await runForge(
    root,
    ["issue", "claim", firstId, "--json"],
    hookEnv(base, device, home, {
      FORGE_SESSION: "sess-claimed",
      FORGE_DAEMON: "0",
    }),
  );
  expect(claimed.exitCode, claimed.stderr + claimed.stdout).toBe(0);
  const warmClaimed = await start("sess-claimed");
  expect(warmClaimed.exitCode, warmClaimed.stderr + warmClaimed.stdout).toBe(0);
  expect(calls.length).toBeGreaterThanOrEqual(5);
  expect(calls.every((c) => c.env.FORGE_SESSION === "sess-claimed")).toBe(true);
  expect(
    calls.some((c) => c.argv.join(" ") === `issue orient ${firstId} --json`),
  ).toBe(true);

  calls.length = 0;
  const coldClaimed = await start("sess-claimed", { FORGE_DAEMON: "0" });
  expect(coldClaimed.exitCode, coldClaimed.stderr + coldClaimed.stdout).toBe(0);
  expect(calls.length).toBe(0);
  expect(parseReply(warmClaimed.stdout).result).toEqual(
    parseReply(coldClaimed.stdout).result,
  );
}, 120_000);

test("integration: session-start falls back to cold execution and never launches a daemon when absent", async () => {
  const { base, device, start } = await createFixture();
  const { keyPath } = protocol.daemonEndpoint(device);
  const probeLog = join(base, "daemon-probes.log");
  const recorder =
    'import{appendFileSync}from"node:fs";if((process.argv[1]??"").includes("forge-daemon"))appendFileSync(process.env.FORGE_DAEMON_PROBE_LOG??"","x");';
  const absent = await start("sess-absent", {
    FORGE_DAEMON_PROBE_LOG: probeLog,
    NODE_OPTIONS: `--import data:text/javascript,${encodeURIComponent(recorder)}`,
  });
  expect(absent.exitCode, absent.stderr + absent.stdout).toBe(0);
  await Bun.sleep(250);
  expect(existsSync(probeLog)).toBe(false);
  expect(existsSync(daemonLaunchMarkerPath(keyPath))).toBe(false);
  const cold = await start("sess-absent", { FORGE_DAEMON: "0" });
  expect(cold.exitCode, cold.stderr + cold.stdout).toBe(0);
  expect(parseReply(absent.stdout).result).toEqual(
    parseReply(cold.stdout).result,
  );
}, 120_000);

test("integration: session-start falls back cleanly when a running daemon declines every call", async () => {
  const { device, start } = await createFixture();
  const key = randomBytes(32);
  const { address, keyPath } = protocol.daemonEndpoint(device);
  let declined = 0;
  const server = await startDaemonServer({
    address,
    key,
    engine: {
      run() {
        declined += 1;
        return Promise.resolve({ v: 1, kind: "decline", reason: "test" });
      },
    },
    onIdle: () => undefined,
  });
  publishDaemonKey(keyPath, key);
  cleanups.push(() => server.close());

  const result = await start("sess-decline");
  expect(result.exitCode, result.stderr + result.stdout).toBe(0);
  expect(declined).toBeGreaterThanOrEqual(3);
  const cold = await start("sess-decline", { FORGE_DAEMON: "0" });
  expect(cold.exitCode, cold.stderr + cold.stdout).toBe(0);
  expect(parseReply(result.stdout).result).toEqual(
    parseReply(cold.stdout).result,
  );
}, 120_000);
