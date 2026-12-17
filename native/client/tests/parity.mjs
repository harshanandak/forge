import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { daemonEndpoint } from "../../../dist/src/assembly/daemon-protocol.js";
import {
  publishDaemonKey,
  startDaemonServer,
} from "../../../dist/src/assembly/daemon-server.js";
import { createForgeEngine } from "../../../dist/src/assembly/engine.js";

const windows = process.platform === "win32";
const packageRoot = resolve(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../..",
);
const nodeBin = resolve(packageRoot, "dist/bin/forge.js");
const nativeBin = resolve(
  packageRoot,
  `native/client/target/release/forge-native${windows ? ".exe" : ""}`,
);
const root = realpathSync(
  mkdtempSync(join(windows ? tmpdir() : "/tmp", "fp-")),
);
const device = join(root, "d");
const project = join(root, "p");
const emptyBin = join(root, "empty-bin");
const workConfig = `schemaVersion: forge.config/1
blocks:
  work:
    source:
      builtin: forge/work
    enabled: true
`;

function run(command, argv, options) {
  return new Promise((done, failed) => {
    const child = spawn(command, argv, {
      windowsHide: true,
      ...options,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (text) => {
      stdout += text;
    });
    child.stderr.setEncoding("utf8").on("data", (text) => {
      stderr += text;
    });
    child.once("error", failed);
    child.once("close", (status) => done({ status, stdout, stderr }));
  });
}

function assertStatusZero(result, label) {
  if (result.status !== 0)
    throw new Error(
      `${label} exited ${String(result.status)}: ${result.stderr || result.stdout}`,
    );
}

let server;
let engine;
try {
  if (!windows) {
    mkdirSync(device);
    chmodSync(device, 0o700);
  }
  mkdirSync(join(project, ".forge"), { recursive: true });
  mkdirSync(emptyBin);
  writeFileSync(join(project, ".forge/config.yaml"), workConfig);
  const baseEnv = {
    ...process.env,
    FORGE_DAEMON: "0",
    FORGE_DEVICE_ROOT: device,
  };
  const created = await run(
    process.execPath,
    [
      nodeBin,
      "issue",
      "create",
      "--input",
      JSON.stringify({ title: "parity" }),
      "--json",
    ],
    { cwd: project, env: baseEnv },
  );
  assertStatusZero(created, "issue create");
  const id = JSON.parse(created.stdout).result.id;
  const key = randomBytes(32);
  const { address, keyPath } = daemonEndpoint(device);
  const inner = createForgeEngine();
  let runs = 0;
  engine = {
    run(call) {
      runs += 1;
      return inner.run(call);
    },
    close: () => inner.close(),
  };
  server = await startDaemonServer({
    address,
    key,
    engine,
    onIdle: () => undefined,
  });
  publishDaemonKey(keyPath, key);
  const env = {
    ...process.env,
    FORGE_DEVICE_ROOT: device,
    PATH: emptyBin,
  };
  delete env.FORGE_DAEMON;
  const missing = `${id.replace(/-\d+$/, "")}-missing`;
  const cases = [
    ["issue", "list", "--json"],
    ["issue", "show", id, "--json"],
    ["issue", "show", missing, "--json"],
  ];
  for (const argv of cases) {
    const before = runs;
    const nodeResult = await run(process.execPath, [nodeBin, ...argv], {
      cwd: project,
      env,
    });
    const nativeResult = await run(nativeBin, argv, { cwd: project, env });
    if (runs !== before + 2)
      throw new Error(
        `${argv.join(" ")} used the daemon ${runs - before} times instead of twice`,
      );
    if (nodeResult.status !== nativeResult.status)
      throw new Error(
        `${argv.join(" ")} exit codes differ: node ${String(nodeResult.status)}, native ${String(nativeResult.status)}`,
      );
    if (nodeResult.stdout !== nativeResult.stdout)
      throw new Error(
        `${argv.join(" ")} stdout differs:\nnode:\n${nodeResult.stdout}\nnative:\n${nativeResult.stdout}`,
      );
  }
  console.log(
    `parity: ${cases.length} cases matched through the daemon with node absent from PATH`,
  );
} finally {
  if (server) await server.close();
  if (engine) await engine.close();
  rmSync(root, { recursive: true, force: true });
}
