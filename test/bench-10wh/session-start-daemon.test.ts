import { afterEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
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
import { pathToFileURL } from "node:url";
import { createSqliteStore } from "../../src/adapters/store-sqlite/index.ts";
import { StateOwner } from "../../src/core/state/index.ts";
import { approvalReply } from "../fixtures/owner-approval.mjs";

type Protocol = typeof import("../../src/assembly/daemon-protocol.ts");
type Server = typeof import("../../src/assembly/daemon-server.ts");
type Engine = typeof import("../../src/assembly/engine.ts");
type Files = typeof import("../../src/assembly/daemon-files.ts");

const built = (path: string) =>
  new URL(`../../dist/src/assembly/${path}`, import.meta.url).href;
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
const bin = resolve(import.meta.dirname, "../../dist/bin/forge.js");
const daemonBin = resolve(
  import.meta.dirname,
  "../../dist/bin/forge-daemon.js",
);
const shortRoot =
  process.platform === "win32" ? tmpdir() : realpathSync("/tmp");

const WARMUPS = 2;
const SAMPLES = 15;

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

async function runNode(
  cwd: string,
  args: readonly string[],
  env: Record<string, string>,
  stdin?: string,
): Promise<{ stdout: string; stderr: string; exitCode: number; ms: number }> {
  const started = performance.now();
  const child = Bun.spawn([node, ...args], {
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
  return { stdout, stderr, exitCode, ms: performance.now() - started };
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

async function setupProject(issueCount: number) {
  const base = realpathSync.native(mkdtempSync(join(shortRoot, "b3136-")));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "r");
  const device = join(base, "d");
  const home = join(base, "h");
  mkdirSync(join(root, ".forge"), { recursive: true });
  mkdirSync(home, { recursive: true });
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
  const initDevice = await runNode(
    root,
    [
      bin,
      "memory",
      "add",
      "--input",
      JSON.stringify({ text: "bench device", level: "device" }),
      "--json",
    ],
    setupEnv,
  );
  expect(initDevice.exitCode, initDevice.stderr + initDevice.stdout).toBe(0);
  const first = await runNode(
    root,
    [
      bin,
      "issue",
      "create",
      "--input",
      JSON.stringify({ title: "Issue 1" }),
      "--json",
    ],
    setupEnv,
  );
  expect(first.exitCode, first.stderr + first.stdout).toBe(0);

  if (issueCount > 1) {
    const opened = await createSqliteStore(root).open({
      path: join(root, ".forge", "state.sqlite"),
      readOnly: false,
    });
    if (!opened.ok) throw new Error(opened.unavailable.reason);
    try {
      const owner = new StateOwner(opened.handle.value, {
        now: () => Date.now(),
      });
      owner.initialize();
      const seed = owner.get("forge/work", "issue:work-1");
      if (!seed) throw new Error("Missing seed issue:work-1");
      const baseValue = seed.value as Record<string, unknown>;
      const actor = { kind: "agent" as const, id: "bench" };
      for (let start = 2; start <= issueCount; start += 500) {
        const end = Math.min(issueCount, start + 499);
        const batch = [];
        for (let n = start; n <= end; n += 1) {
          batch.push({
            key: `issue:work-${n}`,
            expectRevision: 0,
            value: { ...baseValue, id: `work-${n}`, title: `Issue ${n}` },
          });
        }
        owner.putMany("forge/work", batch, actor);
      }
      const floor = owner.get("forge/work", "allocation:issue:work-");
      if (floor) {
        owner.put(
          "forge/work",
          "allocation:issue:work-",
          { prefix: "issue:work-", number: issueCount },
          actor,
          { expectRevision: floor.revision },
        );
      }
    } finally {
      await opened.handle.close();
    }
  }

  const proposed = await runNode(
    root,
    [
      bin,
      "decision",
      "propose",
      "--input",
      JSON.stringify({ title: "Bench decision", text: "Keep start fast" }),
      "--json",
    ],
    setupEnv,
  );
  expect(proposed.exitCode, proposed.stderr + proposed.stdout).toBe(0);
  const dec = (
    JSON.parse(proposed.stdout) as { result: { id: string; revision: number } }
  ).result;
  const claim = { by: "owner", quote: "yes" };
  const challenge = await runNode(
    root,
    [
      bin,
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
    setupEnv,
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
  const adopted = await runNode(
    root,
    [
      bin,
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
    setupEnv,
  );
  expect(adopted.exitCode, adopted.stderr + adopted.stdout).toBe(0);

  const preload = join(base, "peak.mjs");
  writeFileSync(
    preload,
    [
      'import { writeFileSync } from "node:fs";',
      'process.on("exit", () => {',
      "  if (process.env.FORGE_BENCH_PEAK) writeFileSync(process.env.FORGE_BENCH_PEAK, String(process.resourceUsage().maxRSS));",
      "});",
      "",
    ].join("\n"),
  );
  return { base, root, device, home, preload };
}

async function benchmarkScale(issueCount: number) {
  const { base, root, device, home, preload } = await setupProject(issueCount);
  const payload = JSON.stringify({ cwd: root, session_id: "bench-session" });

  let childCount = 0;
  {
    const key = randomBytes(32);
    const { address, keyPath } = protocol.daemonEndpoint(device);
    const engine = createForgeEngine();
    const server = await startDaemonServer({
      address,
      key,
      engine: {
        run(call) {
          childCount += 1;
          return engine.run(call);
        },
      },
      onIdle: () => undefined,
    });
    publishDaemonKey(keyPath, key);
    try {
      const counted = await runNode(
        root,
        [bin, "--hook", "hook.session-start", "--json"],
        hookEnv(base, device, home, { FORGE_SESSION: "bench-session" }),
        payload,
      );
      expect(counted.exitCode, counted.stderr + counted.stdout).toBe(0);
    } finally {
      await server.close();
      await engine.close();
      rmSync(keyPath, { force: true });
    }
  }

  const warmDevice = join(base, "dw");
  const initWarm = await runNode(
    root,
    [
      bin,
      "memory",
      "add",
      "--input",
      JSON.stringify({ text: "warm device", level: "device" }),
      "--json",
    ],
    hookEnv(base, warmDevice, home, {
      FORGE_DAEMON: "0",
      FORGE_SESSION: "setup",
    }),
  );
  expect(initWarm.exitCode, initWarm.stderr + initWarm.stdout).toBe(0);
  const warmKeyPath = protocol.daemonEndpoint(warmDevice).keyPath;
  const daemonProc = Bun.spawn([node, daemonBin], {
    cwd: root,
    env: hookEnv(base, warmDevice, home),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  cleanups.push(async () => {
    daemonProc.kill();
    await daemonProc.exited;
  });
  const readyDeadline = Date.now() + 20_000;
  while (!existsSync(warmKeyPath) && Date.now() < readyDeadline)
    await Bun.sleep(25);
  expect(existsSync(warmKeyPath)).toBe(true);

  const probeLog = join(base, "absent-daemon-probe.log");
  const recorder =
    'import{appendFileSync}from"node:fs";if((process.argv[1]??"").includes("forge-daemon"))appendFileSync(process.env.FORGE_DAEMON_PROBE_LOG??"","x");';
  const absentKeyPath = protocol.daemonEndpoint(device).keyPath;

  let seq = 0;
  async function sample(mode: "off" | "absent" | "warm") {
    seq += 1;
    const peakFile = join(base, `peak-${mode}-${seq}.txt`);
    const targetDevice = mode === "warm" ? warmDevice : device;
    const env = hookEnv(base, targetDevice, home, {
      FORGE_SESSION: "bench-session",
      FORGE_BENCH_PEAK: peakFile,
      ...(mode === "off" ? { FORGE_DAEMON: "0" } : {}),
    });
    const out = await runNode(
      root,
      [
        "--import",
        pathToFileURL(preload).href,
        bin,
        "--hook",
        "hook.session-start",
        "--json",
      ],
      env,
      payload,
    );
    expect(out.exitCode, out.stderr + out.stdout).toBe(0);
    const peakKb = Number(readFileSync(peakFile, "utf8").trim());
    return { ms: out.ms, peakMb: peakKb / 1024, stdout: out.stdout };
  }

  for (let w = 0; w < WARMUPS; w += 1) {
    await sample("off");
    await sample("absent");
    await sample("warm");
  }

  const times: Record<"off" | "absent" | "warm", number[]> = {
    off: [],
    absent: [],
    warm: [],
  };
  const peaks: Record<"off" | "absent" | "warm", number[]> = {
    off: [],
    absent: [],
    warm: [],
  };
  const outputs: Record<"off" | "absent" | "warm", string> = {
    off: "",
    absent: "",
    warm: "",
  };
  const orders: readonly (readonly ("off" | "absent" | "warm")[])[] = [
    ["off", "absent", "warm"],
    ["absent", "warm", "off"],
    ["warm", "off", "absent"],
  ];

  for (let i = 0; i < SAMPLES; i += 1) {
    for (const mode of orders[i % orders.length]!) {
      const res = await sample(mode);
      times[mode].push(res.ms);
      peaks[mode].push(res.peakMb);
      if (outputs[mode] === "") outputs[mode] = res.stdout;
      else expect(res.stdout).toBe(outputs[mode]);
    }
  }

  expect(outputs.warm).toBe(outputs.off);
  expect(outputs.absent).toBe(outputs.off);
  const probed = await runNode(
    root,
    [bin, "--hook", "hook.session-start", "--json"],
    hookEnv(base, device, home, {
      FORGE_SESSION: "bench-session",
      FORGE_DAEMON_PROBE_LOG: probeLog,
      NODE_OPTIONS: `--import data:text/javascript,${encodeURIComponent(recorder)}`,
    }),
    payload,
  );
  expect(probed.exitCode, probed.stderr + probed.stdout).toBe(0);
  expect(probed.stdout).toBe(outputs.off);
  await Bun.sleep(250);
  expect(existsSync(probeLog)).toBe(false);
  expect(existsSync(daemonLaunchMarkerPath(absentKeyPath))).toBe(false);

  const offMed = median(times.off);
  const absentMed = median(times.absent);
  const warmMed = median(times.warm);
  const summary = {
    platform: process.platform,
    issues: issueCount,
    samples: SAMPLES,
    warmups: WARMUPS,
    childCount,
    off: {
      medianMs: Number(offMed.toFixed(1)),
      minMs: Number(Math.min(...times.off).toFixed(1)),
      maxMs: Number(Math.max(...times.off).toFixed(1)),
      medianPeakMb: Number(median(peaks.off).toFixed(1)),
    },
    absent: {
      medianMs: Number(absentMed.toFixed(1)),
      minMs: Number(Math.min(...times.absent).toFixed(1)),
      maxMs: Number(Math.max(...times.absent).toFixed(1)),
      medianPeakMb: Number(median(peaks.absent).toFixed(1)),
      deltaVsOffPct: Number((((absentMed - offMed) / offMed) * 100).toFixed(1)),
    },
    warm: {
      medianMs: Number(warmMed.toFixed(1)),
      minMs: Number(Math.min(...times.warm).toFixed(1)),
      maxMs: Number(Math.max(...times.warm).toFixed(1)),
      medianPeakMb: Number(median(peaks.warm).toFixed(1)),
      deltaVsOffPct: Number((((warmMed - offMed) / offMed) * 100).toFixed(1)),
    },
  };
  console.log(`BENCH_3136_JSON=${JSON.stringify(summary)}`);
  return summary;
}

test("bench: session-start daemon reuse at 20 issues", async () => {
  const small = await benchmarkScale(20);
  expect(small.warm.deltaVsOffPct).toBeLessThanOrEqual(-25);
}, 300_000);

test("bench: session-start daemon reuse at 5000 issues", async () => {
  const large = await benchmarkScale(5000);
  expect(large.warm.deltaVsOffPct).toBeLessThanOrEqual(-25);
}, 300_000);
