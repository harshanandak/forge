import { afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runLocalCli } from "./local-cli.ts";

type Protocol = typeof import("../src/assembly/daemon-protocol.ts");
type Server = typeof import("../src/assembly/daemon-server.ts");
type Engine = typeof import("../src/assembly/engine.ts");
type EngineCall = import("../src/assembly/engine.ts").EngineCall;

const built = (path: string) =>
  new URL(`../dist/src/assembly/${path}`, import.meta.url).href;
const protocol = (await import(built("daemon-protocol.js"))) as Protocol;
const { publishDaemonKey, startDaemonServer } = (await import(
  built("daemon-server.js")
)) as Server;
const { createForgeEngine } = (await import(built("engine.js"))) as Engine;

const foundNode = Bun.which("node");
if (!foundNode) throw new Error("Node runtime required");
const node: string = foundNode;
const packageRoot = resolve(import.meta.dir, "..");
const nodeBin = resolve(packageRoot, "dist/bin/forge.js");
const nativeBin = resolve(
  packageRoot,
  "native/client/target/release",
  process.platform === "win32" ? "forge-native.exe" : "forge-native",
);
const shortRoot = process.platform === "win32" ? tmpdir() : "/tmp";
const workConfig = `schemaVersion: forge.config/1
blocks:
  work:
    source:
      builtin: forge/work
    enabled: true
`;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function fixture() {
  const root = mkdtempSync(join(shortRoot, "fn-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const device = join(root, "d");
  const project = async (name: string, title: string) => {
    const path = join(root, name);
    mkdirSync(join(path, ".forge"), { recursive: true });
    writeFileSync(join(path, ".forge/config.yaml"), workConfig);
    const created = await runLocalCli(path, device, [
      "issue",
      "create",
      "--input",
      JSON.stringify({ title }),
      "--json",
    ]);
    expect(created.status, created.stdout).toBe(0);
    const body = JSON.parse(created.stdout) as { result: { id: string } };
    return { path, id: body.result.id };
  };
  return { root, device, project };
}

interface ProcessResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly status: number | null;
}

function runProcess(
  command: string,
  argv: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<ProcessResult> {
  return new Promise((done, failed) => {
    const child = spawn(command, [...argv], {
      cwd,
      env,
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      stdout += text;
    });
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      stderr += text;
    });
    child.once("error", failed);
    child.once("close", (status) => done({ stdout, stderr, status }));
  });
}

function clientEnv(device: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    FORGE_DAEMON: "1",
    FORGE_DEVICE_ROOT: device,
    FORGE_NATIVE_PACKAGE: packageRoot,
  };
}

function runClients(
  argv: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
) {
  return {
    node: runProcess(node, [nodeBin, ...argv], cwd, env),
    native: runProcess(nativeBin, argv, cwd, env),
  };
}

async function serve(device: string) {
  const key = randomBytes(32);
  const { address, keyPath } = protocol.daemonEndpoint(device);
  const inner = createForgeEngine();
  let daemonRuns = 0;
  const engine = {
    run(call: EngineCall) {
      daemonRuns += 1;
      return inner.run(call);
    },
    close: () => inner.close(),
  };
  const server = await startDaemonServer({
    address,
    key,
    engine,
    onIdle: () => undefined,
  });
  publishDaemonKey(keyPath, key);
  cleanups.push(async () => {
    await server.close();
    await engine.close();
  });
  return { address, keyPath, key, runs: () => daemonRuns };
}

test("integration: forge-native matches the Node client for daemon reads, a missing id, and a declined write", async () => {
  const { device, project } = fixture();
  const alpha = await project("alpha", "a1");
  await serve(device);
  const prefix = alpha.id.replace(/-\d+$/, "");
  const cases: readonly (readonly string[])[] = [
    ["issue", "list", "--json"],
    ["issue", "show", alpha.id, "--json"],
    ["issue", "show", `${prefix}-999`, "--json"],
    ["issue", "create", "--input", "{}", "--json"],
  ];
  for (const argv of cases) {
    const runs = runClients(argv, alpha.path, clientEnv(device));
    const nodeRun = await runs.node;
    const nativeRun = await runs.native;
    expect(nativeRun).toEqual(nodeRun);
  }
}, 120_000);

test("integration: forge-native falls back to the Node CLI when no daemon exists", async () => {
  const { device, project } = fixture();
  const alpha = await project("alpha", "a1");
  const argv = ["issue", "list", "--json"];
  const runs = runClients(argv, alpha.path, clientEnv(device));
  const nodeRun = await runs.node;
  const nativeRun = await runs.native;
  expect(nativeRun).toEqual(nodeRun);
  expect(nativeRun.status).toBe(0);
  expect(nativeRun.stdout).toContain('"a1"');
}, 120_000);

test("integration: forge-native falls back without calling the daemon when the key is readable by others", async () => {
  const { device, project } = fixture();
  const alpha = await project("alpha", "a1");
  const { keyPath, runs: daemonRuns } = await serve(device);
  chmodSync(keyPath, 0o644);
  const argv = ["issue", "list", "--json"];
  const runs = runClients(argv, alpha.path, clientEnv(device));
  const nodeRun = await runs.node;
  const nativeRun = await runs.native;
  expect(nativeRun).toEqual(nodeRun);
  expect(nativeRun.status).toBe(0);
  expect(nativeRun.stdout).toContain('"a1"');
  expect(daemonRuns()).toBe(0);
}, 120_000);

test("integration: forge-native never sends its request to a server with a wrong proof", async () => {
  const { device, project } = fixture();
  const alpha = await project("alpha", "a1");
  const key = randomBytes(32);
  const { address, keyPath } = protocol.daemonEndpoint(device);
  publishDaemonKey(keyPath, key);
  const received: Buffer[] = [];
  const kinds: unknown[] = [];
  const squatter = createServer((socket) => {
    const read = protocol.createFrameReader();
    socket.on("data", (chunk: Buffer) => {
      received.push(chunk);
      for (const frame of read(chunk) as { kind?: unknown }[]) {
        kinds.push(frame.kind);
        if (frame.kind === "hello") {
          socket.write(
            protocol.encodeFrame({
              v: 1,
              kind: "challenge",
              nonce: "wrong-proof-server",
              proof: protocol.daemonProof(
                randomBytes(32),
                "server",
                "wrong-proof-server",
              ),
            }),
          );
        }
      }
    });
  });
  await new Promise<void>((done) => squatter.listen(address, done));
  cleanups.push(
    () => new Promise<void>((done) => squatter.close(() => done())),
  );
  const env = {
    ...clientEnv(device),
    SECRET_PROBE: "not-for-wrong-proofs",
  };
  const result = await runProcess(
    nativeBin,
    ["issue", "list", "--json"],
    alpha.path,
    env,
  );
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('"a1"');
  expect(kinds).toEqual(["hello", "hello"]);
  expect(Buffer.concat(received).toString("utf8")).not.toContain(
    "not-for-wrong-proofs",
  );
}, 120_000);
