import { afterEach, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, connect } from "node:net";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runLocalCli } from "../local-cli.ts";

type Protocol = typeof import("../../src/assembly/daemon-protocol.ts");
type Server = typeof import("../../src/assembly/daemon-server.ts");
type Engine = typeof import("../../src/assembly/engine.ts");
type Client = typeof import("../../src/assembly/daemon-client.ts");
type Files = typeof import("../../src/assembly/daemon-files.ts");
type Reply = import("../../src/assembly/daemon-protocol.ts").DaemonReply;

const built = (path: string) =>
  new URL(`../../dist/src/assembly/${path}`, import.meta.url).href;
const protocol = (await import(built("daemon-protocol.js"))) as Protocol;
const { daemonStartFailure, publishDaemonKey, startDaemonServer } =
  (await import(built("daemon-server.js"))) as Server;
const { createForgeEngine } = (await import(built("engine.js"))) as Engine;
const { daemonCliCall, readDaemonKey, requestDaemon } = (await import(
  built("daemon-client.js")
)) as Client;
const { daemonLaunchMarkerPath } = (await import(
  built("daemon-files.js")
)) as Files;

const found = Bun.which("node");
if (!found) throw new Error("Node runtime required");
const node: string = found;
const bin = resolve("dist/bin/forge.js");
const shortRoot =
  process.platform === "win32" ? tmpdir() : realpathSync("/tmp");
const workConfig = (enabled: boolean) =>
  `schemaVersion: forge.config/1\nblocks:\n  work:\n    source:\n      builtin: forge/work\n    enabled: ${enabled}\n`;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function fixture() {
  const root = mkdtempSync(join(shortRoot, "fd-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const device = join(root, "d");
  const project = async (name: string, titles: readonly string[]) => {
    const path = join(root, name);
    mkdirSync(join(path, ".forge"), { recursive: true });
    writeFileSync(join(path, ".forge/config.yaml"), workConfig(true));
    for (const title of titles) {
      const created = await runLocalCli(path, device, [
        "issue",
        "create",
        "--input",
        JSON.stringify({ title }),
        "--json",
      ]);
      expect(created.status, created.stdout).toBe(0);
    }
    return path;
  };
  return { root, device, project };
}

const key = randomBytes(32);
const testAddress = (device: string) =>
  protocol.daemonEndpoint(device, randomUUID()).address;

async function serve(device: string) {
  const address = testAddress(device);
  const engine = createForgeEngine();
  const server = await startDaemonServer({
    address,
    key,
    engine,
    onIdle: () => undefined,
  });
  cleanups.push(async () => {
    await server.close();
    await engine.close();
  });
  const env = { ...process.env, FORGE_DEVICE_ROOT: device } as Record<
    string,
    string
  >;
  const call = (cwd: string, argv: readonly string[]) =>
    requestDaemon(address, key, { v: 1, kind: "cli", argv, cwd, env });
  return { call };
}

async function createDevice(root: string, device: string): Promise<void> {
  const created = await runLocalCli(root, device, [
    "memory",
    "add",
    "--input",
    JSON.stringify({ text: "device", level: "device" }),
    "--json",
  ]);
  expect(created.status, created.stdout).toBe(0);
}

async function occupy(address: string): Promise<void> {
  const squatter = createServer((socket) => socket.destroy());
  await new Promise<void>((done) => squatter.listen(address, done));
  cleanups.push(
    () => new Promise<void>((done) => squatter.close(() => done())),
  );
}

function withoutDaemonEnv(
  extra: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  delete env.FORGE_DAEMON;
  return env;
}

function daemonProbe(root: string, device: string) {
  const probeLog = join(root, "daemon-probes.log");
  const recorder =
    'import{appendFileSync}from"node:fs";if((process.argv[1]??"").includes("forge-daemon"))appendFileSync(process.env.FORGE_DAEMON_PROBE_LOG??"","x");';
  return {
    probeLog,
    env: withoutDaemonEnv({
      FORGE_DEVICE_ROOT: device,
      FORGE_DAEMON_PROBE_LOG: probeLog,
      NODE_OPTIONS: `--import data:text/javascript,${encodeURIComponent(recorder)}`,
    }),
  };
}

function runCatalog(cwd: string, env: NodeJS.ProcessEnv) {
  return spawnSync(node, [bin, "catalog", "list", "--json"], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
  });
}

const titles = (stdout: string): string[] =>
  (
    JSON.parse(stdout) as { result: { items: { title: string }[] } }
  ).result.items
    .map((item) => item.title)
    .sort();

test("integration: the daemon answers reads per caller cwd and matches the in-process result", async () => {
  const { device, project } = fixture();
  const alpha = await project("alpha", ["a1", "a2"]);
  const beta = await project("beta", ["b1"]);
  const daemon = await serve(device);
  const ownCwd = process.cwd();
  const listed = await daemon.call(alpha, ["issue", "list", "--json"]);
  const other = await daemon.call(beta, ["issue", "list", "--json"]);
  const local = await runLocalCli(alpha, device, ["issue", "list", "--json"]);
  if (listed.kind !== "done" || other.kind !== "done")
    throw new Error(`daemon did not answer: ${JSON.stringify(listed)}`);
  expect(listed.exitCode).toBe(0);
  expect(titles(listed.stdout)).toEqual(["a1", "a2"]);
  expect(titles(other.stdout)).toEqual(["b1"]);
  expect(titles(listed.stdout)).toEqual(titles(local.stdout));
  expect(process.cwd()).toBe(ownCwd);
}, 120_000);

test("daemon config errors identify only the project folder", async () => {
  const { root, device, project } = fixture();
  mkdirSync(device, { recursive: true });
  const broken = join(root, "broken project");
  await project("broken project", []);
  writeFileSync(join(broken, ".forge/config.yaml"), "blocks: [\n");
  const daemon = await serve(device);
  const reply = await daemon.call(broken, ["issue", "list", "--json"]);
  if (reply.kind !== "done") throw new Error("daemon did not answer");
  expect(reply.exitCode).toBe(6);
  expect(reply.stdout).toContain("Project broken project: .forge/config.yaml");
  for (const spelling of [broken, broken.replaceAll("\\", "/")])
    expect(reply.stdout).not.toContain(JSON.stringify(spelling).slice(1, -1));
}, 60_000);

const request = (device: string, argv: readonly string[]) =>
  ({
    v: 1,
    kind: "cli",
    argv,
    cwd: device,
    env: { FORGE_DEVICE_ROOT: device, SECRET_PROBE: "not-for-squatters" },
  }) as const;

test("integration: a client never sends its request to a server that cannot prove the key", async () => {
  const { device } = fixture();
  mkdirSync(device, { recursive: true });
  const address = testAddress(device);
  const received: string[] = [];
  const squatter = createServer((socket) => {
    socket.on("data", (chunk: Buffer) => {
      received.push(chunk.toString("utf8"));
      socket.write(
        protocol.encodeFrame({
          v: 1,
          kind: "challenge",
          nonce: "n",
          proof: protocol.daemonProof(randomBytes(32), "server", "n"),
        }),
      );
    });
  });
  await new Promise<void>((done) => squatter.listen(address, done));
  cleanups.push(
    () => new Promise<void>((done) => squatter.close(() => done())),
  );
  const outcome = await requestDaemon(
    address,
    key,
    request(device, ["issue", "list"]),
  );
  expect(outcome).toEqual({ kind: "failed" });
  expect(received.join("")).not.toContain("not-for-squatters");
  expect(received.join("")).toContain('"kind":"hello"');
}, 30_000);

test("integration: the daemon runs nothing for a client that cannot prove the key", async () => {
  const { device } = fixture();
  mkdirSync(device, { recursive: true });
  const address = testAddress(device);
  const runs: string[][] = [];
  const server = await startDaemonServer({
    address,
    key,
    engine: {
      run(call) {
        runs.push([...call.argv]);
        return Promise.resolve({ v: 1, kind: "done", exitCode: 0, stdout: "" });
      },
    },
    onIdle: () => undefined,
  });
  cleanups.push(() => server.close());
  const outcome = await requestDaemon(
    address,
    randomBytes(32),
    request(device, ["issue", "list"]),
  );
  expect(outcome).toEqual({ kind: "failed" });
  for (const proof of ["forged", "é".repeat(64)]) {
    const forged = await new Promise<string>((done) => {
      const socket = connect(address);
      let text = "";
      socket.once("connect", () => {
        socket.write(protocol.encodeFrame({ v: 1, kind: "hello", nonce: "x" }));
        socket.write(
          protocol.encodeFrame({
            ...request(device, ["issue", "list"]),
            proof,
          }),
        );
      });
      socket.on("data", (chunk: Buffer) => {
        text += chunk.toString("utf8");
      });
      socket.once("close", () => done(text));
      socket.once("error", () => done(text));
    });
    expect(forged).not.toContain('"kind":"done"');
  }
  expect(runs).toEqual([]);
  expect(
    await requestDaemon(address, key, request(device, ["issue", "list"])),
  ).toMatchObject({ kind: "done" });
  expect(runs).toEqual([["issue", "list"]]);
}, 30_000);

test("integration: the daemon goes idle only after its last reply", async () => {
  const { device } = fixture();
  mkdirSync(device, { recursive: true });
  const address = testAddress(device);
  const pending = Promise.withResolvers<Reply>();
  const events: string[] = [];
  let idled = Promise.withResolvers<void>();
  const server = await startDaemonServer({
    address,
    key,
    idleMs: 100,
    engine: {
      run() {
        events.push("run");
        return pending.promise;
      },
    },
    onIdle: () => {
      events.push("idle");
      idled.resolve();
    },
  });
  cleanups.push(() => server.close());
  const reply = requestDaemon(address, key, request(device, ["issue", "list"]));
  while (!events.includes("run")) await Bun.sleep(5);
  idled = Promise.withResolvers<void>();
  await Bun.sleep(400);
  expect(events.slice(events.indexOf("run"))).toEqual(["run"]);
  pending.resolve({ v: 1, kind: "done", exitCode: 0, stdout: "" });
  expect(await reply).toMatchObject({ kind: "done" });
  await idled.promise;
  expect(events.slice(events.indexOf("run"))).toEqual(["run", "idle"]);
}, 30_000);

test("integration: a reply finishing after close does not rearm the idle timer", async () => {
  const { device } = fixture();
  mkdirSync(device, { recursive: true });
  const address = testAddress(device);
  const pending = Promise.withResolvers<Reply>();
  const events: string[] = [];
  const server = await startDaemonServer({
    address,
    key,
    idleMs: 50,
    engine: {
      run() {
        events.push("run");
        return pending.promise;
      },
    },
    onIdle: () => {
      events.push("idle");
    },
  });
  const reply = requestDaemon(address, key, request(device, ["issue", "list"]));
  while (!events.includes("run")) await Bun.sleep(5);
  const closed = server.close();
  pending.resolve({ v: 1, kind: "done", exitCode: 0, stdout: "" });
  expect(await reply).toMatchObject({ kind: "done" });
  await closed;
  await Bun.sleep(300);
  expect(events.slice(events.indexOf("run"))).toEqual(["run"]);
}, 30_000);

test("integration: a connection accepted after close starts cannot queue new work", () => {
  const probe = spawnSync(
    process.execPath,
    [
      resolve("test/assembly/daemon-close-race.fixture.ts"),
      built("daemon-server.js"),
      built("daemon-protocol.js"),
    ],
    { encoding: "utf8", windowsHide: true, timeout: 20_000 },
  );
  expect(probe.stdout.trim(), probe.stderr).toBe("closed");
  expect(probe.status, probe.stderr).toBe(0);
}, 30_000);

const IDLE_CLOSE_PROBE = `
import { connect } from "node:net";
const [serverUrl, address] = process.argv.slice(1);
const { startDaemonServer } = await import(serverUrl);
const server = await startDaemonServer({
  address,
  key: Buffer.alloc(32, 1),
  engine: { run: () => Promise.resolve({ v: 1, kind: "done", exitCode: 0, stdout: "" }) },
  onIdle: () => undefined,
});
const idle = connect(address);
idle.on("error", () => undefined);
await new Promise((done) => idle.once("connect", done));
const result = await Promise.race([
  server.close().then(() => "closed"),
  new Promise((done) => setTimeout(() => done("pending"), 5000)),
]);
process.stdout.write(result);
process.exit(0);
`;

test("integration: closing the daemon under Node drops connections that never finished a request", () => {
  const { device } = fixture();
  mkdirSync(device, { recursive: true });
  const probe = spawnSync(
    node,
    [
      "--input-type=module",
      "-e",
      IDLE_CLOSE_PROBE,
      built("daemon-server.js"),
      testAddress(device),
    ],
    { encoding: "utf8", windowsHide: true, timeout: 20_000 },
  );
  expect(probe.stdout, probe.stderr).toBe("closed");
}, 30_000);

test("integration: a held read queue lets a claim run once locally and keeps help and unknown commands warm", async () => {
  const { device, project } = fixture();
  const cwd = await project("held", ["one"]);
  const listed = await runLocalCli(cwd, device, ["issue", "list", "--json"]);
  const { id } = (
    JSON.parse(listed.stdout) as { result: { items: { id: string }[] } }
  ).result.items[0]!;
  const gate = Promise.withResolvers<void>();
  const engine = createForgeEngine(
    undefined,
    gate.promise,
    undefined,
    () => new AbortController().signal,
  );
  const { address, keyPath } = protocol.daemonEndpoint(device);
  publishDaemonKey(keyPath, key);
  const contacts: string[][] = [];
  const server = await startDaemonServer({
    address,
    key,
    onIdle: () => undefined,
    engine: {
      run(call) {
        contacts.push([...call.argv]);
        return engine.run(call);
      },
    },
  });
  cleanups.push(async () => {
    gate.resolve();
    await server.close();
    await engine.close();
  });
  const env = { FORGE_DEVICE_ROOT: device, FORGE_SESSION: "held-claim" };
  const run = (argv: string[]) =>
    engine.run({
      argv,
      cwd,
      env: { ...process.env, ...env },
    });
  const waiting = [
    ["issue", "list", "--json"],
    ["unknown.operation"],
    ["issue", "claim", "--help"],
    ["issue.claim", "-h"],
    ["help", "issue", "claim"],
  ];
  let settled = 0;
  const pending = waiting.map((argv) =>
    run(argv).finally(() => {
      settled++;
    }),
  );
  const immediate = async (argv: string[]) => {
    const reply = await Promise.race([run(argv), Promise.resolve("queued")]);
    expect(reply, argv.join(" ")).toMatchObject({ kind: "decline" });
  };
  for (const argv of [
    ["--json", "issue", "--text", "claim", id],
    ["issue.create", "--json"],
    ["--hook", "issue.list"],
    ["--mcp"],
    ["issue.list", "--input=-"],
    ["issue", "list", "--input", "-"],
  ])
    await immediate(argv);
  for (const folder of readdirSync("src/blocks")) {
    const path = join("src/blocks", folder, "forge.block.json");
    if (!existsSync(path)) continue;
    const { operations } = JSON.parse(readFileSync(path, "utf8")) as {
      operations: Record<
        string,
        import("../../src/generated/types.ts").OperationDeclaration
      >;
    };
    for (const [op, d] of Object.entries(operations)) {
      if (!d.effects.length && d.context !== "leased" && !d.foregroundOnly)
        continue;
      for (const name of new Set([op, d.cli ?? op, ...(d.formerly ?? [])])) {
        await immediate([name]);
        await immediate(["--input", "{}", ...name.split("."), "--json"]);
      }
    }
  }
  const argv = ["issue", "claim", id, "--json"];
  const child = Bun.spawn([node, bin, ...argv], {
    cwd,
    env: withoutDaemonEnv(env),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [status, out, err] = await Promise.all([
    child.exited,
    child.stdout.text(),
    child.stderr.text(),
  ]);
  expect(status, out + err).toBe(0);
  expect(JSON.parse(out)).toMatchObject({
    ok: true,
    result: { id, generation: 1 },
  });
  expect(contacts).toEqual([argv]);
  expect(settled).toBe(0);
  gate.resolve();
  const replies = await Promise.all(pending);
  expect(replies[0]).toMatchObject({ kind: "done", exitCode: 0 });
  expect(replies[1]).toMatchObject({ kind: "done", exitCode: 3 });
  for (const reply of replies.slice(2))
    expect(reply).toMatchObject({ kind: "done", exitCode: 0 });
}, 120_000);

test("integration: the forge bin prints the daemon reply and falls back in-process on a decline", async () => {
  const { device, project } = fixture();
  const alpha = await project("alpha", ["a1"]);
  const { address, keyPath } = protocol.daemonEndpoint(device);
  publishDaemonKey(keyPath, key);
  let decline = false;
  const seen: string[][] = [];
  const server = await startDaemonServer({
    address,
    key,
    engine: {
      run(call) {
        seen.push([...call.argv]);
        return Promise.resolve(
          decline
            ? { v: 1, kind: "decline", reason: "test" }
            : { v: 1, kind: "done", exitCode: 3, stdout: "from-daemon\n" },
        );
      },
    },
    onIdle: () => undefined,
  });
  cleanups.push(() => server.close());
  const run = (daemonEnv?: string) =>
    new Promise<{ stdout: string; stderr: string; status: number | null }>(
      (done, failed) => {
        const env = withoutDaemonEnv({ FORGE_DEVICE_ROOT: device });
        if (daemonEnv !== undefined) env.FORGE_DAEMON = daemonEnv;
        const child = spawn(node, [bin, "issue", "list", "--json"], {
          cwd: alpha,
          env,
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
      },
    );
  const served = await run();
  expect(served.stdout).toBe("from-daemon\n");
  expect(served.status).toBe(3);
  const disabled = await run("0");
  expect(disabled.status, disabled.stdout + disabled.stderr).toBe(0);
  expect(titles(disabled.stdout)).toEqual(["a1"]);
  decline = true;
  const fallback = await run();
  expect(fallback.status, fallback.stdout + fallback.stderr).toBe(0);
  expect(titles(fallback.stdout)).toEqual(["a1"]);
  expect(seen).toEqual([
    ["issue", "list", "--json"],
    ["issue", "list", "--json"],
  ]);
}, 120_000);

test.each([
  {
    name: "explains an empty failed daemon reply",
    reply: "",
    reported:
      "forge: the Forge daemon returned exit code 1 with an empty reply. Set FORGE_DAEMON=0 to run without the daemon.\n",
  },
  {
    name: "adds nothing to a failed daemon reply that has output",
    reply: '{"ok":false}\n',
    reported: "",
  },
])(
  "integration: issue show $name",
  async ({ reply, reported }) => {
    const { device, project } = fixture();
    const alpha = await project("alpha", ["a1"]);
    const { address, keyPath } = protocol.daemonEndpoint(device);
    publishDaemonKey(keyPath, key);
    const server = await startDaemonServer({
      address,
      key,
      engine: {
        run: () =>
          Promise.resolve({ v: 1, kind: "done", exitCode: 1, stdout: reply }),
      },
      onIdle: () => undefined,
    });
    cleanups.push(() => server.close());
    const child = Bun.spawn([node, bin, "issue", "show", "forge-1"], {
      cwd: alpha,
      env: withoutDaemonEnv({ FORGE_DEVICE_ROOT: device }),
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
    const [stdout, stderr, status] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ stdout, stderr, status }).toEqual({
      stdout: reply,
      stderr: reported,
      status: 1,
    });
  },
  120_000,
);

test("unrelated missing files do not suggest creating a device folder", () => {
  expect(
    daemonStartFailure(
      Object.assign(new Error("missing file"), { code: "ENOENT" }),
    ),
  ).toBe(
    "Check that the Forge device folder exists and is private to your account.",
  );
}, 30_000);

test("integration: a daemon leaves a missing device folder absent and explains how to create it", () => {
  const { root } = fixture();
  const result = spawnSync(node, [resolve("dist/bin/forge-daemon.js")], {
    env: { ...process.env, FORGE_DEVICE_ROOT: join(root, "missing") },
    encoding: "utf8",
    timeout: 20_000,
    windowsHide: true,
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(1);
  expect(existsSync(join(root, "missing"))).toBe(false);
  expect(result.stderr).toBe(
    `forge-daemon: could not start. The device folder is missing. Let Forge create it by saving a note, then start the daemon. In PowerShell or sh, run: echo '{"text":"Device initialized","level":"device"}' | forge memory add --input -\n`,
  );
  expect(result.stderr).not.toContain(root);
}, 30_000);

function runBackground(
  entry: string,
  args: readonly string[],
  env: Readonly<Record<string, string>> = {},
) {
  const result = spawnSync(node, [resolve(`dist/bin/${entry}.js`), ...args], {
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: 20_000,
    windowsHide: true,
  });
  expect(result.error).toBeUndefined();
  const { status, stdout, stderr } = result;
  return { status, stdout, stderr };
}

test("integration: a daemon that cannot publish its key says so without naming the path", async () => {
  const { root, device } = fixture();
  await createDevice(root, device);
  publishDaemonKey(protocol.daemonEndpoint(device).keyPath, key);
  const keyFiles = readdirSync(device).filter((name) =>
    /^daemon-[0-9a-f]+\.key$/.test(name),
  );
  expect(keyFiles).toHaveLength(1);
  rmSync(join(device, keyFiles[0]!));
  mkdirSync(join(device, keyFiles[0]!));
  const result = runBackground("forge-daemon", [], {
    FORGE_DEVICE_ROOT: device,
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(
    /^forge-daemon: could not start \((?:EISDIR|EPERM|EACCES)\)\. Check that the Forge device folder exists and is private to your account\.\n$/,
  );
  expect(result.stderr).not.toContain(root);
}, 60_000);

test("integration: a daemon that finds its address taken stays silent because another daemon serves it", async () => {
  const { root, device } = fixture();
  await createDevice(root, device);
  await occupy(protocol.daemonEndpoint(device).address);
  expect(
    runBackground("forge-daemon", [], { FORGE_DEVICE_ROOT: device }),
  ).toEqual({ status: 0, stdout: "", stderr: "" });
}, 60_000);

test.each([{ args: [] }, { args: ["first-folder", "second-folder"] }])(
  "integration: the report sender says what it expected when given $args",
  ({ args }) => {
    expect(runBackground("forge-report-sender", args)).toEqual({
      status: 2,
      stdout: "",
      stderr:
        "forge-report-sender: expected one argument, the Forge device folder. Forge starts this program itself.\n",
    });
  },
  30_000,
);

test("integration: the cloud reply refresher names a fixed cause when it cannot run", () => {
  const { root } = fixture();
  const settings = JSON.stringify({
    schema: 2,
    origin: "https://forge.example.test",
    home: join(root, "missing"),
    device: "dev-1",
    projects: [
      { identity: "11111111-1111-4111-8111-111111111111", project: "proj" },
    ],
  });
  const run = (value: string) =>
    runBackground("cloud-reply-refresher", [], {
      FORGE_CLOUD_REPLY_REFRESH: value,
    });
  expect(run("{}")).toEqual({
    status: 1,
    stdout: "",
    stderr:
      "cloud-reply-refresher: stopped because it has no valid settings; Forge starts this program itself.\n",
  });
  expect(run(settings)).toEqual({
    status: 1,
    stdout: "",
    stderr:
      "cloud-reply-refresher: stopped because its lock in the Forge cache folder could not be created.\n",
  });
}, 60_000);

test("integration: the forge bin substitutes input stdin before a daemon call", async () => {
  const { device, project } = fixture();
  const alpha = await project("alpha", ["a1"]);
  const { address, keyPath } = protocol.daemonEndpoint(device);
  publishDaemonKey(keyPath, key);
  const seen: string[][] = [];
  const server = await startDaemonServer({
    address,
    key,
    engine: {
      run(call) {
        seen.push([...call.argv]);
        return Promise.resolve({
          v: 1,
          kind: "done",
          exitCode: 3,
          stdout: "from-daemon\n",
        });
      },
    },
    onIdle: () => undefined,
  });
  cleanups.push(() => server.close());
  const result = await new Promise<{
    stdout: string;
    stderr: string;
    status: number | null;
  }>((done, failed) => {
    const child = spawn(
      node,
      [bin, "issue", "list", "--input", "-", "--json"],
      { cwd: alpha, env: withoutDaemonEnv({ FORGE_DEVICE_ROOT: device }) },
    );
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
    child.stdin.end('{"full":true}');
  });
  expect(result.stdout).toBe("from-daemon\n");
  expect(result.status, result.stderr).toBe(3);
  expect(seen).toEqual([
    ["issue", "list", "--input", '{"full":true}', "--json"],
  ]);
}, 120_000);

test("integration: a client sends nothing when the daemon key file is not private", async () => {
  const { device, project } = fixture();
  const alpha = await project("alpha", ["a1"]);
  const { address, keyPath } = protocol.daemonEndpoint(device);
  const runs: string[][] = [];
  const server = await startDaemonServer({
    address,
    key,
    engine: {
      run(call) {
        runs.push([...call.argv]);
        return Promise.resolve({ v: 1, kind: "done", exitCode: 0, stdout: "" });
      },
    },
    onIdle: () => undefined,
  });
  cleanups.push(() => server.close());
  expect(await readDaemonKey(device, keyPath)).toBe("absent");
  publishDaemonKey(keyPath, key);
  expect(await readDaemonKey(device, keyPath)).toEqual(key);
  linkSync(keyPath, `${keyPath}.shared`);
  expect(await readDaemonKey(device, keyPath)).toBe("untrusted");
  const outcome = await daemonCliCall(
    ["issue", "list"],
    { FORGE_DEVICE_ROOT: device },
    alpha,
  );
  expect(outcome).toEqual({ kind: "failed" });
  expect(runs).toEqual([]);
}, 60_000);

test("integration: a daemon that cannot start is launched at most once across two calls", async () => {
  const { root, device } = fixture();
  await createDevice(root, device);
  const { address } = protocol.daemonEndpoint(device);
  await occupy(address);
  const probe = daemonProbe(root, device);
  const first = runCatalog(root, probe.env);
  expect(first.error).toBeUndefined();
  expect(first.status, first.stderr).toBe(0);
  const deadline = Date.now() + 20_000;
  while (!existsSync(probe.probeLog) && Date.now() < deadline)
    await Bun.sleep(5);
  expect(existsSync(probe.probeLog)).toBe(true);
  const second = runCatalog(root, probe.env);
  expect(second.error).toBeUndefined();
  expect(second.status, second.stderr).toBe(0);
  await Bun.sleep(250);
  expect(readFileSync(probe.probeLog, "utf8")).toBe("x");
}, 120_000);

test("integration: an unwritable launch marker serves in-process without a daemon launch", async () => {
  const { root, device } = fixture();
  await createDevice(root, device);
  const { address, keyPath } = protocol.daemonEndpoint(device);
  await occupy(address);
  mkdirSync(daemonLaunchMarkerPath(keyPath));
  const probe = daemonProbe(root, device);
  const result = runCatalog(root, probe.env);
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('"ok":true');
  await Bun.sleep(250);
  expect(existsSync(probe.probeLog)).toBe(false);
}, 120_000);

test("integration: FORGE_DAEMON=0 runs in-process without launching a daemon", async () => {
  const { root, device } = fixture();
  await createDevice(root, device);
  const { address } = protocol.daemonEndpoint(device);
  await occupy(address);
  const probe = daemonProbe(root, device);
  const result = runCatalog(root, { ...probe.env, FORGE_DAEMON: "0" });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('"ok":true');
  await Bun.sleep(250);
  expect(existsSync(probe.probeLog)).toBe(false);
}, 120_000);

test("integration: FORGE_DAEMON=existing reuses a running daemon and never launches one when absent", async () => {
  const { root, device, project } = fixture();
  const alpha = await project("alpha", ["a1"]);
  const { address, keyPath } = protocol.daemonEndpoint(device);
  const probe = daemonProbe(root, device);
  const absent = runCatalog(alpha, { ...probe.env, FORGE_DAEMON: "existing" });
  expect(absent.error).toBeUndefined();
  expect(absent.status, absent.stderr).toBe(0);
  expect(absent.stdout).toContain('"ok":true');
  await Bun.sleep(250);
  expect(existsSync(probe.probeLog)).toBe(false);
  expect(existsSync(daemonLaunchMarkerPath(keyPath))).toBe(false);

  const seen: string[][] = [];
  const server = await startDaemonServer({
    address,
    key,
    engine: {
      run(call) {
        seen.push([...call.argv]);
        return Promise.resolve({
          v: 1,
          kind: "done",
          exitCode: 0,
          stdout: "reused-daemon\n",
        });
      },
    },
    onIdle: () => undefined,
  });
  publishDaemonKey(keyPath, key);
  cleanups.push(() => server.close());

  const child = Bun.spawn([node, bin, "issue", "list", "--json"], {
    cwd: alpha,
    env: withoutDaemonEnv({
      FORGE_DEVICE_ROOT: device,
      FORGE_DAEMON: "existing",
    }),
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const [stdout, stderr, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect({ stdout, stderr, status }).toEqual({
    stdout: "reused-daemon\n",
    stderr: "",
    status: 0,
  });
  expect(seen).toEqual([["issue", "list", "--json"]]);
}, 120_000);

test("integration: losing one authenticated socket aborts only its own read", async () => {
  const { device } = fixture();
  mkdirSync(device);
  const address = testAddress(device);
  const first = Promise.withResolvers<AbortSignal>();
  const second = Promise.withResolvers<AbortSignal>();
  const released = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const server = await startDaemonServer({
    address,
    key,
    onIdle: () => undefined,
    engine: {
      async run(call) {
        if (!call.signal) throw new Error("Missing socket cancellation");
        if (call.argv[0] === "first") {
          first.resolve(call.signal);
          call.signal.addEventListener("abort", () => cancelled.resolve(), {
            once: true,
          });
          await cancelled.promise;
        } else {
          second.resolve(call.signal);
          await released.promise;
        }
        return { v: 1, kind: "done", exitCode: 0, stdout: "" };
      },
    },
  });
  const socket = connect(address);
  cleanups.push(async () => {
    socket.destroy();
    released.resolve();
    cancelled.resolve();
    await server.close();
  });
  const read = protocol.createFrameReader();
  socket.on("data", (chunk: Buffer) => {
    for (const frame of read(chunk)) {
      const challenge = protocol.parseChallenge(frame)!;
      socket.write(
        protocol.encodeFrame({
          ...request(device, ["first"]),
          proof: protocol.daemonProof(key, "client", challenge.nonce),
        }),
      );
    }
  });
  socket.write(
    protocol.encodeFrame({ v: 1, kind: "hello", nonce: randomUUID() }),
  );
  const lost = await first.promise;
  const reply = requestDaemon(address, key, request(device, ["second"]));
  const kept = await second.promise;
  socket.destroy();
  await cancelled.promise;
  expect(lost.aborted).toBe(true);
  expect(kept.aborted).toBe(false);
  released.resolve();
  expect(await reply).toMatchObject({ kind: "done" });
}, 30000);
