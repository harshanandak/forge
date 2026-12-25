import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  REPO_ROOT,
  UNBUNDLED_DIST,
  createWorkspace,
  emitBench,
  parseRecorder,
  prepareBundledPackage,
  runSync,
  startDaemon,
  summarize,
  writeRecorderScript,
} from "./helpers.ts";

function runColdPhases(
  distDir: string,
  args: readonly string[],
  env: Record<string, string>,
  cwd: string,
): Record<string, number> {
  const script = join(REPO_ROOT, "tools/bench/hot-phases.mjs");
  const isBundled = distDir !== UNBUNDLED_DIST;
  if (!isBundled) {
    const res = runSync("node", [script, "cold", "--", ...args], {
      cwd,
      env,
      timeoutMs: 30_000,
    });
    if (res.exitCode !== 0) throw new Error(`hot-phases failed: ${res.stderr}`);
    return JSON.parse(res.stdout.trim()) as Record<string, number>;
  }
  const dir = mkdtempSync(join(tmpdir(), "f10p-"));
  try {
    const cmdUrl = pathToFileURL(join(distDir, "src/assembly/cli-command.js")).href;
    const idxUrl = pathToFileURL(join(distDir, "src/assembly/cli-index.js")).href;
    const probe = [
      `const bootMs = performance.now();`,
      `const command = await import(${JSON.stringify(cmdUrl)});`,
      `const index = await import(${JSON.stringify(idxUrl)});`,
      `const modulesDone = performance.now();`,
      `const realWrite = process.stdout.write.bind(process.stdout);`,
      `process.stdout.write = () => true;`,
      `let composed = 0, worked = 0, exitCode = -1;`,
      `await index.withLocalCommandAssembly(true, async (assembly) => {`,
      `  composed = performance.now();`,
      `  exitCode = await command.dispatchLocalCommand(${JSON.stringify(args)}, assembly);`,
      `  worked = performance.now();`,
      `  return exitCode;`,
      `});`,
      `const closed = performance.now();`,
      `process.stdout.write = realWrite;`,
      `realWrite(JSON.stringify({ bootMs, modulesMs: modulesDone - bootMs, composeMs: composed - modulesDone, workMs: worked - composed, closeMs: closed - worked, exitCode }) + "\\n");`,
    ].join("\n");
    const res = runSync("node", ["--input-type=module", "-e", probe], {
      cwd,
      env,
      timeoutMs: 30_000,
    });
    if (res.exitCode !== 0) throw new Error(`bundled phase probe failed: ${res.stderr}`);
    return JSON.parse(res.stdout.trim()) as Record<string, number>;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("bench cold phase breakdown and deterministic fs/module/ipc counts", async () => {
  const bundled = await prepareBundledPackage();
  const recDir = mkdtempSync(join(tmpdir(), "f10rec-"));
  const recorder = writeRecorderScript(recDir);
  const ws = createWorkspace({
    forgeBin: bundled.forgeBin,
    issueCount: 20,
    memoryCount: 20,
  });
  try {
    const coldEnv = { ...ws.env, FORGE_DAEMON: "0" };
    const warmEnv = { ...ws.env, FORGE_DAEMON: "1" };

    const bundledPhases = {
      help: runColdPhases(join(bundled.root, "dist"), ["--help"], coldEnv, ws.project),
      issueShow: runColdPhases(join(bundled.root, "dist"), ["issue", "show", ws.sampleIssueId], coldEnv, ws.project),
      issueList: runColdPhases(join(bundled.root, "dist"), ["issue", "list"], coldEnv, ws.project),
      issueReady: runColdPhases(join(bundled.root, "dist"), ["issue", "ready"], coldEnv, ws.project),
      memorySearch: runColdPhases(join(bundled.root, "dist"), ["memory", "search", "speed"], coldEnv, ws.project),
    };

    const unbundledPhases = {
      help: runColdPhases(UNBUNDLED_DIST, ["--help"], coldEnv, ws.project),
      issueShow: runColdPhases(UNBUNDLED_DIST, ["issue", "show", ws.sampleIssueId], coldEnv, ws.project),
      issueList: runColdPhases(UNBUNDLED_DIST, ["issue", "list"], coldEnv, ws.project),
      memorySearch: runColdPhases(UNBUNDLED_DIST, ["memory", "search", "speed"], coldEnv, ws.project),
    };

    const record = (bin: string, args: readonly string[], env: Record<string, string>) => {
      const res = runSync("node", ["--import", pathToFileURL(recorder).href, bin, ...args], {
        cwd: ws.project,
        env,
        timeoutMs: 30_000,
      });
      return {
        ms: Number(res.ms.toFixed(2)),
        exitCode: res.exitCode,
        counts: parseRecorder(res.stderr) ?? null,
      };
    };

    const coldCounts = {
      bundledHelp: record(bundled.forgeBin, ["--help"], coldEnv),
      bundledShow: record(bundled.forgeBin, ["issue", "show", ws.sampleIssueId], coldEnv),
      bundledList: record(bundled.forgeBin, ["issue", "list"], coldEnv),
      bundledMemory: record(bundled.forgeBin, ["memory", "search", "speed"], coldEnv),
      unbundledShow: record(join(UNBUNDLED_DIST, "bin/forge.js"), ["issue", "show", ws.sampleIssueId], coldEnv),
    };

    const daemon = await startDaemon(bundled.daemonBin, warmEnv, ws.project);
    let warmClientCounts: Record<string, unknown>;
    let daemonWriteDeclineCounts: Record<string, unknown>;
    let daemonServerWarmStats: Record<string, unknown>;
    try {
      runSync("node", [bundled.forgeBin, "issue", "show", ws.sampleIssueId], {
        cwd: ws.project,
        env: warmEnv,
      });
      warmClientCounts = {
        bundledShowWarm: record(bundled.forgeBin, ["issue", "show", ws.sampleIssueId], warmEnv),
        bundledListWarm: record(bundled.forgeBin, ["issue", "list"], warmEnv),
        bundledVersion: record(bundled.forgeBin, ["--version"], coldEnv),
      };
      daemonWriteDeclineCounts = {
        createDaemonOn: record(
          bundled.forgeBin,
          ["issue", "create", "--input", JSON.stringify({ title: "rec write" })],
          warmEnv,
        ),
        createDaemonOff: record(
          bundled.forgeBin,
          ["issue", "create", "--input", JSON.stringify({ title: "rec write off" })],
          coldEnv,
        ),
      };

      const ipcProbe = [
        `import { readDaemonKey, requestDaemon } from ${JSON.stringify(pathToFileURL(join(bundled.root, "dist/src/assembly/cli-daemon-client.js")).href)};`,
        `import { daemonEndpoint } from ${JSON.stringify(pathToFileURL(join(bundled.root, "dist/src/assembly/daemon-protocol.js")).href)};`,
        `const deviceRoot = process.env.FORGE_DEVICE_ROOT;`,
        `const t0 = performance.now();`,
        `const ep = daemonEndpoint(deviceRoot);`,
        `const t1 = performance.now();`,
        `const key = await readDaemonKey(deviceRoot, ep.keyPath);`,
        `const t2 = performance.now();`,
        `const envObj = {};`,
        `for (const [k, v] of Object.entries(process.env)) if (v !== undefined) envObj[k] = v;`,
        `const envBytes = Buffer.byteLength(JSON.stringify(envObj), "utf8");`,
        `const rtts = [];`,
        `for (let i = 0; i < 15; i += 1) {`,
        `  const a = performance.now();`,
        `  await requestDaemon(ep.address, key, { v: 1, kind: "cli", argv: ["issue", "show", ${JSON.stringify(ws.sampleIssueId)}], cwd: process.cwd(), env: envObj });`,
        `  rtts.push(performance.now() - a);`,
        `}`,
        `const declineStart = performance.now();`,
        `const declined = await requestDaemon(ep.address, key, { v: 1, kind: "cli", argv: ["issue", "create", "--input", JSON.stringify({ title: "probe" })], cwd: process.cwd(), env: envObj });`,
        `const declineMs = performance.now() - declineStart;`,
        `console.log(JSON.stringify({ endpointMs: t1 - t0, readKeyMs: t2 - t1, envBytes, envKeys: Object.keys(envObj).length, rtts, declineMs, declineKind: declined.kind, declineReason: declined.reason ?? null }));`,
      ].join("\n");
      const probeRes = runSync("node", ["--input-type=module", "-e", ipcProbe], {
        cwd: ws.project,
        env: warmEnv,
        timeoutMs: 30_000,
      });
      if (probeRes.exitCode !== 0) {
        throw new Error(`ipcProbe failed: ${probeRes.stderr}`);
      }
      const parsed = JSON.parse(probeRes.stdout.trim()) as {
        endpointMs: number;
        readKeyMs: number;
        envBytes: number;
        envKeys: number;
        rtts: number[];
        declineMs: number;
        declineKind: string;
        declineReason: string | null;
      };
      daemonServerWarmStats = {
        endpointMs: Number(parsed.endpointMs.toFixed(2)),
        readKeyMs: Number(parsed.readKeyMs.toFixed(2)),
        envBytes: parsed.envBytes,
        envKeys: parsed.envKeys,
        firstRttMs: Number((parsed.rtts[0] ?? 0).toFixed(2)),
        warmRtt: summarize(parsed.rtts.slice(1)),
        declineMs: Number(parsed.declineMs.toFixed(2)),
        declineKind: parsed.declineKind,
        declineReason: parsed.declineReason,
      };
    } finally {
      await daemon.stop();
    }

    emitBench("phases-and-counts", {
      bundledPhases,
      unbundledPhases,
      coldCounts,
      warmClientCounts,
      daemonWriteDeclineCounts,
      daemonServerWarmStats,
    });
    expect(true).toBe(true);
  } finally {
    ws.dispose();
    rmSync(recDir, { recursive: true, force: true });
    bundled.dispose();
  }
}, 180_000);

test("bench large repo file count impact on project detection", async () => {
  const bundled = await prepareBundledPackage();
  const recDir = mkdtempSync(join(tmpdir(), "f10lrec-"));
  const recorder = writeRecorderScript(recDir);
  const smallWs = createWorkspace({
    forgeBin: bundled.forgeBin,
    issueCount: 20,
    extraRootFiles: 0,
    extraNestedFiles: 0,
  });
  const bigWs = createWorkspace({
    forgeBin: bundled.forgeBin,
    issueCount: 20,
    extraRootFiles: 500,
    extraNestedFiles: 500,
  });
  const { mkdirSync: mkDir, writeFileSync: wf } = await import("node:fs");
  for (const ws of [smallWs, bigWs]) {
    wf(
      join(ws.project, "package.json"),
      JSON.stringify({
        name: "bench-app",
        packageManager: "npm@10.0.0",
        scripts: { test: "node -e 0", build: "node -e 0", lint: "node -e 0" },
      }),
    );
    wf(join(ws.project, "Makefile"), "test:\n\tnode -e 0\n");
    wf(join(ws.project, "tsconfig.json"), "{}\n");
    mkDir(join(ws.project, ".github/workflows"), { recursive: true });
    wf(join(ws.project, ".github/workflows/ci.yml"), "name: CI\non: push\njobs:\n  t:\n    runs-on: ubuntu-latest\n");
    mkDir(join(ws.project, "docs/adr"), { recursive: true });
    wf(join(ws.project, "docs/adr/0001-init.md"), "# ADR 1\n");
  }
  try {
    const measure = (ws: typeof smallWs) => {
      const env = { ...ws.env, FORGE_DAEMON: "0" };
      const detectUrl = pathToFileURL(join(UNBUNDLED_DIST, "src/blocks/project/index.js")).href;
      const detectCode = [
        `import { detectProject, createFolderFiles } from ${JSON.stringify(detectUrl)};`,
        `const t0 = performance.now();`,
        `const report = detectProject(createFolderFiles(process.cwd()));`,
        `const ms = performance.now() - t0;`,
        `console.log(JSON.stringify({ ms, observations: report.observations.length }));`,
      ].join("\n");
      const detectSamples: number[] = [];
      let detectCounts: unknown = null;
      for (let i = 0; i < 7; i += 1) {
        const res = runSync("node", ["--input-type=module", "-e", detectCode], {
          cwd: ws.project,
          env,
        });
        if (res.exitCode !== 0) throw new Error(res.stderr);
        const parsed = JSON.parse(res.stdout.trim()) as { ms: number };
        if (i > 0) detectSamples.push(parsed.ms);
      }
      const detRec = runSync(
        "node",
        ["--import", pathToFileURL(recorder).href, "--input-type=module", "-e", detectCode],
        { cwd: ws.project, env },
      );
      detectCounts = parseRecorder(detRec.stderr) ?? null;

      const coldSamples: number[] = [];
      for (let i = 0; i < 5; i += 1) {
        const res = runSync("node", [bundled.forgeBin, "issue", "show", ws.sampleIssueId], {
          cwd: ws.project,
          env,
        });
        if (i > 0) coldSamples.push(res.ms);
      }
      const showRec = runSync(
        "node",
        ["--import", pathToFileURL(recorder).href, bundled.forgeBin, "issue", "show", ws.sampleIssueId],
        { cwd: ws.project, env },
      );
      return {
        detect: summarize(detectSamples),
        detectCounts,
        coldShow: summarize(coldSamples),
        showCounts: parseRecorder(showRec.stderr) ?? null,
      };
    };

    emitBench("large-repo", {
      smallRepo: measure(smallWs),
      largeRepo500Root500Nested: measure(bigWs),
    });
    expect(true).toBe(true);
  } finally {
    smallWs.dispose();
    bigWs.dispose();
    rmSync(recDir, { recursive: true, force: true });
    bundled.dispose();
  }
}, 180_000);
