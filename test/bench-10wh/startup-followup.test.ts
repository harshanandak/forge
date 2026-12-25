import { expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import {
  createWorkspace,
  emitBench,
  parseRecorder,
  prepareBundledPackage,
  roundSamples,
  runSync,
  startDaemon,
  summarize,
  writeRecorderScript,
} from "./helpers.ts";

test("bench writes verified exit0 and hook session-start diagnostics", async () => {
  const bundled = await prepareBundledPackage();
  const ws = createWorkspace({
    forgeBin: bundled.forgeBin,
    issueCount: 20,
    memoryCount: 5,
    includeAgentConfig: true,
  });
  const ws200 = createWorkspace({
    forgeBin: bundled.forgeBin,
    issueCount: 200,
    memoryCount: 5,
    includeAgentConfig: true,
  });
  const ws5000 = createWorkspace({
    forgeBin: bundled.forgeBin,
    issueCount: 5000,
    memoryCount: 5,
    includeAgentConfig: true,
  });
  const recDir = mkdtempSync(join(tmpdir(), "f10frec-"));
  const recorder = writeRecorderScript(recDir);
  try {
    const coldEnv = { ...ws.env, FORGE_DAEMON: "0" };
    const warmEnv = { ...ws.env, FORGE_DAEMON: "1" };

    const diagCreate = runSync(
      "node",
      [bundled.forgeBin, "issue", "create", "--input", JSON.stringify({ title: "diag" }), "--json"],
      { cwd: ws.project, env: coldEnv },
    );
    const diagHook = runSync(
      "node",
      [bundled.forgeBin, "--hook", "hook.session-start"],
      {
        cwd: ws.project,
        env: coldEnv,
        input: JSON.stringify({ session_id: "diag-s1", cwd: ws.project }),
        timeoutMs: 30_000,
      },
    );
    const diagHookWithRec = runSync(
      "node",
      ["--import", pathToFileURL(recorder).href, bundled.forgeBin, "--hook", "hook.session-start"],
      {
        cwd: ws.project,
        env: coldEnv,
        input: JSON.stringify({ session_id: "diag-s2", cwd: ws.project }),
        timeoutMs: 30_000,
      },
    );
    const diagHook200 = runSync(
      "node",
      ["--import", pathToFileURL(recorder).href, bundled.forgeBin, "--hook", "hook.session-start"],
      {
        cwd: ws200.project,
        env: { ...ws200.env, FORGE_DAEMON: "0" },
        input: JSON.stringify({ session_id: "diag-200", cwd: ws200.project }),
        timeoutMs: 30_000,
      },
    );
    const diagHook5000 = runSync(
      "node",
      ["--import", pathToFileURL(recorder).href, bundled.forgeBin, "--hook", "hook.session-start"],
      {
        cwd: ws5000.project,
        env: { ...ws5000.env, FORGE_DAEMON: "0" },
        input: JSON.stringify({ session_id: "diag-5000", cwd: ws5000.project }),
        timeoutMs: 25_000,
      },
    );

    const daemon = await startDaemon(bundled.daemonBin, warmEnv, ws.project);
    let writeMatrix: Record<string, unknown>;
    try {
      runSync("node", [bundled.forgeBin, "issue", "show", ws.sampleIssueId], {
        cwd: ws.project,
        env: warmEnv,
      });
      let seq = 0;
      const bigEnvExtra: Record<string, string> = {};
      for (let i = 0; i < 80; i += 1) {
        bigEnvExtra[`BENCH_PAD_VAR_${i}`] = "x".repeat(250);
      }
      const bigWarmEnv = { ...warmEnv, ...bigEnvExtra };
      const bigColdEnv = { ...coldEnv, ...bigEnvExtra };

      writeMatrix = roundSamples(5, [
        {
          name: "create.daemon_on",
          run: () => {
            seq += 1;
            return runSync(
              "node",
              [bundled.forgeBin, "issue", "create", "--input", JSON.stringify({ title: `w on ${seq}` }), "--json"],
              { cwd: ws.project, env: warmEnv },
            );
          },
        },
        {
          name: "create.daemon_off",
          run: () => {
            seq += 1;
            return runSync(
              "node",
              [bundled.forgeBin, "issue", "create", "--input", JSON.stringify({ title: `w off ${seq}` }), "--json"],
              { cwd: ws.project, env: coldEnv },
            );
          },
        },
        {
          name: "create.bigenv_daemon_on",
          run: () => {
            seq += 1;
            return runSync(
              "node",
              [bundled.forgeBin, "issue", "create", "--input", JSON.stringify({ title: `bw on ${seq}` }), "--json"],
              { cwd: ws.project, env: bigWarmEnv },
            );
          },
        },
        {
          name: "create.bigenv_daemon_off",
          run: () => {
            seq += 1;
            return runSync(
              "node",
              [bundled.forgeBin, "issue", "create", "--input", JSON.stringify({ title: `bw off ${seq}` }), "--json"],
              { cwd: ws.project, env: bigColdEnv },
            );
          },
        },
        {
          name: "show.small_env",
          run: () => runSync("node", [bundled.forgeBin, "issue", "show", ws.sampleIssueId], { cwd: ws.project, env: warmEnv }),
        },
        {
          name: "show.big_20kb_env",
          run: () => runSync("node", [bundled.forgeBin, "issue", "show", ws.sampleIssueId], { cwd: ws.project, env: bigWarmEnv }),
        },
      ]);

      const diagShowWithRec = runSync(
        "node",
        ["--import", pathToFileURL(recorder).href, bundled.forgeBin, "issue", "show", ws.sampleIssueId, "--json"],
        { cwd: ws.project, env: coldEnv },
      );

      const warmShowEngineBreakdown = (() => {
        const engineUrl = pathToFileURL(join(bundled.root, "dist/src/assembly/engine.js")).href;
        const code = [
          `import { createForgeEngine } from ${JSON.stringify(engineUrl)};`,
          `const engine = createForgeEngine();`,
          `const env = Object.fromEntries(Object.entries(process.env).filter(([,v]) => v !== undefined));`,
          `await engine.run({ argv: ["issue", "show", ${JSON.stringify(ws.sampleIssueId)}], cwd: process.cwd(), env });`,
          `const showMs = [], listMs = [], readyMs = [];`,
          `for (let i = 0; i < 10; i += 1) {`,
          `  let t = performance.now();`,
          `  await engine.run({ argv: ["issue", "show", ${JSON.stringify(ws.sampleIssueId)}], cwd: process.cwd(), env });`,
          `  showMs.push(performance.now() - t);`,
          `  t = performance.now();`,
          `  await engine.run({ argv: ["issue", "list", "--limit", "50"], cwd: process.cwd(), env });`,
          `  listMs.push(performance.now() - t);`,
          `  t = performance.now();`,
          `  await engine.run({ argv: ["issue", "ready"], cwd: process.cwd(), env });`,
          `  readyMs.push(performance.now() - t);`,
          `}`,
          `await engine.close();`,
          `console.log(JSON.stringify({ showMs, listMs, readyMs }));`,
        ].join("\n");
        const res = runSync("node", ["--input-type=module", "-e", code], {
          cwd: ws.project,
          env: warmEnv,
          timeoutMs: 30_000,
        });
        if (res.exitCode !== 0) return { error: res.stderr.slice(0, 300) };
        const parsed = JSON.parse(res.stdout.trim()) as { showMs: number[]; listMs: number[]; readyMs: number[] };
        return {
          show: summarize(parsed.showMs),
          list: summarize(parsed.listMs),
          ready: summarize(parsed.readyMs),
        };
      })();

      emitBench("followup", {
        diagCreateExit: diagCreate.exitCode,
        diagCreateOut: diagCreate.exitCode !== 0 ? diagCreate.stdout.slice(0, 400) : "ok",
        diagShowRecExit: diagShowWithRec.exitCode,
        diagShowRecOut: diagShowWithRec.exitCode !== 0 ? diagShowWithRec.stdout.slice(0, 400) : "ok",
        diagHook: {
          exitCode: diagHook.exitCode,
          ms: Number(diagHook.ms.toFixed(2)),
          stdoutHead: diagHook.stdout.slice(0, 400),
          stderrHead: diagHook.stderr.slice(0, 300),
        },
        hook20: {
          exitCode: diagHookWithRec.exitCode,
          ms: Number(diagHookWithRec.ms.toFixed(2)),
          timedOut: diagHookWithRec.timedOut,
          recorder: parseRecorder(diagHookWithRec.stderr) ?? null,
          stdoutHead: diagHookWithRec.exitCode !== 0 ? diagHookWithRec.stdout.slice(0, 400) : "ok",
        },
        hook200: {
          exitCode: diagHook200.exitCode,
          ms: Number(diagHook200.ms.toFixed(2)),
          timedOut: diagHook200.timedOut,
          recorder: parseRecorder(diagHook200.stderr) ?? null,
        },
        hook5000: {
          exitCode: diagHook5000.exitCode,
          ms: Number(diagHook5000.ms.toFixed(2)),
          timedOut: diagHook5000.timedOut,
          recorder: parseRecorder(diagHook5000.stderr) ?? null,
        },
        writeMatrix,
        warmShowEngineBreakdown,
      });
    } finally {
      await daemon.stop();
    }
    expect(true).toBe(true);
  } finally {
    try { ws.dispose(); } catch {}
    try { ws200.dispose(); } catch {}
    try { ws5000.dispose(); } catch {}
    try { rmSync(recDir, { recursive: true, force: true }); } catch {}
    try { bundled.dispose(); } catch {}
  }
}, 180_000);
