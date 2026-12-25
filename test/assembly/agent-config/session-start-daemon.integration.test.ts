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

const parseReply = (stdout: string): HookReply =>
  JSON.parse(stdout) as HookReply;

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

const found = Bun.which("node");
if (!found) throw new Error("Node runtime required");
const node: string = found;
const bin = resolve(import.meta.dirname, "../../../dist/bin/forge.js");
const shortRoot =
  process.platform === "win32" ? tmpdir() : realpathSync("/tmp");

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function hookEnv(
  base: string,
  device: string,
  home: string,
  extra: Readonly<Record<string, string | undefined>> = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env))
    if (value !== undefined) env[name] = value;
  delete env.FORGE_DAEMON;
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    FORGE_HOME: join(base, "f"),
    FORGE_DEVICE_ROOT: device,
    FORGE_SESSION: "",
    FORGE_HARNESS: "",
    CLAUDE_CODE_SESSION_ID: "",
    CODEX_SESSION_ID: "",
    CODEX_THREAD_ID: "",
  });
  for (const [name, value] of Object.entries(extra)) {
    if (value === undefined) delete env[name];
    else env[name] = value;
  }
  return env;
}

async function runForge(
  cwd: string,
  args: readonly string[],
  env: Record<string, string>,
  stdin?: string,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const child = Bun.spawn([node, bin, ...args], {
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

function stampBase(device: string, root: string, session: string): string {
  const hash = createHash("sha256")
    .update(JSON.stringify([root, session]))
    .digest("hex");
  return join(device, "orientation", hash);
}

function readStampFiles(device: string, root: string, session: string) {
  const base = stampBase(device, root, session);
  const read = (path: string) =>
    existsSync(path) ? readFileSync(path, "utf8") : undefined;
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
  const coldEnv = hookEnv(base, device, home, {
    FORGE_DAEMON: "0",
    FORGE_SESSION: "setup",
  });
  const initDevice = await runForge(
    root,
    [
      "memory",
      "add",
      "--input",
      JSON.stringify({ text: "test device", level: "device" }),
      "--json",
    ],
    coldEnv,
  );
  expect(initDevice.exitCode, initDevice.stderr + initDevice.stdout).toBe(0);
  const create = async (title: string) => {
    const out = await runForge(
      root,
      ["issue", "create", "--input", JSON.stringify({ title }), "--json"],
      coldEnv,
    );
    expect(out.exitCode, out.stderr + out.stdout).toBe(0);
    return (JSON.parse(out.stdout) as { result: { id: string } }).result.id;
  };
  const firstId = await create("First ready issue");
  const secondId = await create("Second ready issue");
  const proposed = await runForge(
    root,
    [
      "decision",
      "propose",
      "--input",
      JSON.stringify({
        title: "Keep hooks fast",
        text: "Reuse running daemon",
      }),
      "--json",
    ],
    coldEnv,
  );
  expect(proposed.exitCode, proposed.stderr + proposed.stdout).toBe(0);
  const dec = (
    JSON.parse(proposed.stdout) as { result: { id: string; revision: number } }
  ).result;
  const claim = { by: "owner", quote: "yes" };
  const challenge = await runForge(
    root,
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
    coldEnv,
  );
  const approval = approvalReply(
    JSON.parse(challenge.stdout) as {
      ok: boolean;
      result: unknown;
      error?: { code: string; message?: string };
    },
    { harness: "fixture", thread: "fixture" },
    claim.quote,
  );
  const adopted = await runForge(
    root,
    [
      "decision",
      "adopt",
      "--input",
      JSON.stringify({
        id: dec.id,
        expectRevision: dec.revision,
        approval,
      }),
      "--json",
    ],
    coldEnv,
  );
  expect(adopted.exitCode, adopted.stderr + adopted.stdout).toBe(0);
  return { base, root, device, home, firstId, secondId };
}

test("integration: session-start reuses an already-running daemon with identical output, stamps, and session identity", async () => {
  const { base, root, device, home, firstId } = await createFixture();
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

  const payload = JSON.stringify({ cwd: root, session_id: "sess-unclaimed" });
  const warm = await runForge(
    root,
    ["--hook", "hook.session-start"],
    hookEnv(base, device, home, { FORGE_SESSION: "sess-unclaimed" }),
    payload,
  );
  expect(warm.exitCode, warm.stderr + warm.stdout).toBe(0);
  const warmReply = parseReply(warm.stdout);
  expect(warmReply.ok).toBe(true);
  const warmStamps = readStampFiles(device, root, "sess-unclaimed");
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
  const cold = await runForge(
    root,
    ["--hook", "hook.session-start"],
    hookEnv(base, device, home, {
      FORGE_SESSION: "sess-unclaimed",
      FORGE_DAEMON: "0",
    }),
    payload,
  );
  expect(cold.exitCode, cold.stderr + cold.stdout).toBe(0);
  const coldReply = parseReply(cold.stdout);
  expect(calls.length).toBe(0);
  expect(warmReply.result).toEqual(coldReply.result);
  expect(readStampFiles(device, root, "sess-unclaimed")).toEqual(warmStamps);

  const claimed = await runForge(
    root,
    ["issue", "claim", firstId, "--json"],
    hookEnv(base, device, home, {
      FORGE_SESSION: "sess-claimed",
      FORGE_DAEMON: "0",
    }),
  );
  expect(claimed.exitCode, claimed.stderr + claimed.stdout).toBe(0);

  const claimedPayload = JSON.stringify({
    cwd: root,
    session_id: "sess-claimed",
  });
  const warmClaimed = await runForge(
    root,
    ["--hook", "hook.session-start"],
    hookEnv(base, device, home, { FORGE_SESSION: "sess-claimed" }),
    claimedPayload,
  );
  expect(warmClaimed.exitCode, warmClaimed.stderr + warmClaimed.stdout).toBe(0);
  expect(calls.length).toBeGreaterThanOrEqual(4);
  for (const call of calls) {
    expect(call.env.FORGE_SESSION).toBe("sess-claimed");
  }
  expect(
    calls.some((c) => c.argv.join(" ") === `issue orient ${firstId} --json`),
  ).toBe(true);

  calls.length = 0;
  const coldClaimed = await runForge(
    root,
    ["--hook", "hook.session-start"],
    hookEnv(base, device, home, {
      FORGE_SESSION: "sess-claimed",
      FORGE_DAEMON: "0",
    }),
    claimedPayload,
  );
  expect(coldClaimed.exitCode, coldClaimed.stderr + coldClaimed.stdout).toBe(0);
  expect(calls.length).toBe(0);
  expect(parseReply(warmClaimed.stdout).result).toEqual(
    parseReply(coldClaimed.stdout).result,
  );
}, 120_000);

test("integration: session-start falls back to cold execution and never launches a daemon when absent", async () => {
  const { base, root, device, home } = await createFixture();
  const { keyPath } = protocol.daemonEndpoint(device);
  const probeLog = join(base, "daemon-probes.log");
  const recorder =
    'import{appendFileSync}from"node:fs";if((process.argv[1]??"").includes("forge-daemon"))appendFileSync(process.env.FORGE_DAEMON_PROBE_LOG??"","x");';
  const payload = JSON.stringify({ cwd: root, session_id: "sess-absent" });

  const absent = await runForge(
    root,
    ["--hook", "hook.session-start"],
    hookEnv(base, device, home, {
      FORGE_SESSION: "sess-absent",
      FORGE_DAEMON_PROBE_LOG: probeLog,
      NODE_OPTIONS: `--import data:text/javascript,${encodeURIComponent(recorder)}`,
    }),
    payload,
  );
  expect(absent.exitCode, absent.stderr + absent.stdout).toBe(0);
  await Bun.sleep(250);
  expect(existsSync(probeLog)).toBe(false);
  expect(existsSync(daemonLaunchMarkerPath(keyPath))).toBe(false);

  const cold = await runForge(
    root,
    ["--hook", "hook.session-start"],
    hookEnv(base, device, home, {
      FORGE_SESSION: "sess-absent",
      FORGE_DAEMON: "0",
    }),
    payload,
  );
  expect(cold.exitCode, cold.stderr + cold.stdout).toBe(0);
  expect(parseReply(absent.stdout).result).toEqual(
    parseReply(cold.stdout).result,
  );
}, 120_000);

test("integration: session-start falls back cleanly when a running daemon declines every call", async () => {
  const { base, root, device, home } = await createFixture();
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

  const payload = JSON.stringify({ cwd: root, session_id: "sess-decline" });
  const result = await runForge(
    root,
    ["--hook", "hook.session-start"],
    hookEnv(base, device, home, { FORGE_SESSION: "sess-decline" }),
    payload,
  );
  expect(result.exitCode, result.stderr + result.stdout).toBe(0);
  expect(declined).toBeGreaterThanOrEqual(3);

  const cold = await runForge(
    root,
    ["--hook", "hook.session-start"],
    hookEnv(base, device, home, {
      FORGE_SESSION: "sess-decline",
      FORGE_DAEMON: "0",
    }),
    payload,
  );
  expect(cold.exitCode, cold.stderr + cold.stdout).toBe(0);
  expect(parseReply(result.stdout).result).toEqual(
    parseReply(cold.stdout).result,
  );
}, 120_000);
