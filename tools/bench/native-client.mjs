import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const packageRoot = resolve(
  fileURLToPath(new URL(".", import.meta.url)),
  "../..",
);
const nodeBin = resolve(packageRoot, "dist/bin/forge.js");
const nativeBin = resolve(
  packageRoot,
  "native/client/target/release",
  process.platform === "win32" ? "forge-native.exe" : "forge-native",
);
const root = mkdtempSync(join(tmpdir(), "forge-native-bench-"));
const device = join(root, "device");
const project = join(root, "project");
const empty = join(root, "empty.js");
const workConfig = `schemaVersion: forge.config/1
blocks:
  work:
    source:
      builtin: forge/work
    enabled: true
`;

function run(command, argv, options = {}) {
  return new Promise((done, failed) => {
    const child = spawn(command, argv, {
      windowsHide: true,
      ...options,
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8").on("data", (text) => {
      stdout += text;
    });
    child.stderr?.setEncoding("utf8").on("data", (text) => {
      stderr += text;
    });
    child.once("error", failed);
    child.once("close", (status) => done({ status, stdout, stderr }));
  });
}

async function timed(command, argv, options) {
  const started = performance.now();
  const result = await run(command, argv, options);
  const elapsed = performance.now() - started;
  if (result.status !== 0) {
    throw new Error(
      `${command} exited ${String(result.status)}: ${result.stderr || result.stdout}`,
    );
  }
  return elapsed;
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle];
}

async function main() {
  mkdirSync(join(project, ".forge"), { recursive: true });
  writeFileSync(join(project, ".forge/config.yaml"), workConfig);
  writeFileSync(empty, "");
  const baseEnv = { ...process.env, FORGE_DEVICE_ROOT: device };
  const created = await run(
    process.execPath,
    [
      nodeBin,
      "issue",
      "create",
      "--input",
      JSON.stringify({ title: "benchmark" }),
      "--json",
    ],
    { cwd: project, env: baseEnv },
  );
  if (created.status !== 0) throw new Error(created.stderr || created.stdout);
  const id = JSON.parse(created.stdout).result.id;
  const protocol = await import(
    new URL("../../dist/src/assembly/daemon-protocol.js", import.meta.url).href
  );
  const { publishDaemonKey, startDaemonServer } = await import(
    new URL("../../dist/src/assembly/daemon-server.js", import.meta.url).href
  );
  const { createForgeEngine } = await import(
    new URL("../../dist/src/assembly/engine.js", import.meta.url).href
  );
  const key = randomBytes(32);
  const { address, keyPath } = protocol.daemonEndpoint(device);
  const engine = createForgeEngine();
  const server = await startDaemonServer({
    address,
    key,
    engine,
    onIdle: () => undefined,
  });
  publishDaemonKey(keyPath, key);
  const daemonEnv = {
    ...baseEnv,
    FORGE_DAEMON: "1",
    FORGE_NATIVE_PACKAGE: packageRoot,
  };
  const directEnv = { ...baseEnv };
  delete directEnv.FORGE_DAEMON;
  const argv = ["issue", "show", id, "--json"];
  const lanes = [
    {
      label: "forge-native with daemon",
      measure: () => timed(nativeBin, argv, { cwd: project, env: daemonEnv }),
    },
    {
      label: "Node client with daemon",
      measure: () =>
        timed(process.execPath, [nodeBin, ...argv], {
          cwd: project,
          env: daemonEnv,
        }),
    },
    {
      label: "Node CLI without daemon",
      measure: () =>
        timed(process.execPath, [nodeBin, ...argv], {
          cwd: project,
          env: directEnv,
        }),
    },
    {
      label: "git log -1",
      measure: () => timed("git", ["log", "-1"], { cwd: packageRoot }),
    },
    {
      label: "empty Node script",
      measure: () => timed(process.execPath, [empty], { cwd: project }),
    },
  ];
  await lanes[0].measure();
  await lanes[1].measure();
  const runs = [];
  try {
    for (let runIndex = 0; runIndex < 3; runIndex += 1) {
      const samples = lanes.map(() => []);
      for (let round = 0; round < 30; round += 1) {
        const offset = round % lanes.length;
        for (let position = 0; position < lanes.length; position += 1) {
          const laneIndex = (offset + position) % lanes.length;
          samples[laneIndex].push(await lanes[laneIndex].measure());
        }
      }
      runs.push(samples.map(median));
    }
  } finally {
    await server.close();
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  }
  console.log("| lane | run 1 median ms | run 2 median ms | run 3 median ms |");
  console.log("| --- | ---: | ---: | ---: |");
  lanes.forEach((lane, index) => {
    const values = runs.map((run) => run[index].toFixed(3));
    console.log(`| ${lane.label} | ${values.join(" | ")} |`);
  });
}

main().catch((error) => {
  rmSync(root, { recursive: true, force: true });
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
