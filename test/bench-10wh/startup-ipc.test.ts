import { expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:net";
import { daemonEndpoint } from "../../src/assembly/daemon-protocol.ts";
import {
  UNBUNDLED_DIST,
  createWorkspace,
  emitBench,
  prepareBundledPackage,
  roundSamples,
  runAsync,
  runSync,
  startDaemon,
  summarize,
} from "./helpers.ts";

const N = 7;

test("bench startup core matrix bundled vs unbundled and cold vs warm daemon", async () => {
  const bundled = await prepareBundledPackage();
  const unbundledBin = join(UNBUNDLED_DIST, "bin/forge.js");
  const unbundledDaemon = join(UNBUNDLED_DIST, "bin/forge-daemon.js");
  const ws = createWorkspace({
    forgeBin: bundled.forgeBin,
    issueCount: 20,
    memoryCount: 20,
  });
  try {
    const coldEnv = { ...ws.env, FORGE_DAEMON: "0" };
    const warmEnv = { ...ws.env, FORGE_DAEMON: "1" };

    const bundledDaemon = await startDaemon(bundled.daemonBin, warmEnv, ws.project);
    let resultsWarm: Record<string, unknown>;
    try {
      resultsWarm = roundSamples(N, [
        {
          name: "floor.node_e_0",
          run: () => runSync("node", ["-e", "0"], { cwd: ws.project, env: coldEnv }),
        },
        {
          name: "bundled.version",
          run: () => runSync("node", [bundled.forgeBin, "--version"], { cwd: ws.project, env: coldEnv }),
        },
        {
          name: "unbundled.version",
          run: () => runSync("node", [unbundledBin, "--version"], { cwd: ws.project, env: coldEnv }),
        },
        {
          name: "bundled.cold.help",
          run: () => runSync("node", [bundled.forgeBin, "--help"], { cwd: ws.project, env: coldEnv }),
        },
        {
          name: "bundled.warm.help",
          run: () => runSync("node", [bundled.forgeBin, "--help"], { cwd: ws.project, env: warmEnv }),
        },
        {
          name: "bundled.cold.issue_show",
          run: () => runSync("node", [bundled.forgeBin, "issue", "show", ws.sampleIssueId], { cwd: ws.project, env: coldEnv }),
        },
        {
          name: "bundled.warm.issue_show",
          run: () => runSync("node", [bundled.forgeBin, "issue", "show", ws.sampleIssueId], { cwd: ws.project, env: warmEnv }),
        },
        {
          name: "bundled.cold.issue_list",
          run: () => runSync("node", [bundled.forgeBin, "issue", "list"], { cwd: ws.project, env: coldEnv }),
        },
        {
          name: "bundled.warm.issue_list",
          run: () => runSync("node", [bundled.forgeBin, "issue", "list"], { cwd: ws.project, env: warmEnv }),
        },
        {
          name: "bundled.cold.issue_ready",
          run: () => runSync("node", [bundled.forgeBin, "issue", "ready"], { cwd: ws.project, env: coldEnv }),
        },
        {
          name: "bundled.warm.issue_ready",
          run: () => runSync("node", [bundled.forgeBin, "issue", "ready"], { cwd: ws.project, env: warmEnv }),
        },
        {
          name: "bundled.cold.memory_search",
          run: () => runSync("node", [bundled.forgeBin, "memory", "search", "speed"], { cwd: ws.project, env: coldEnv }),
        },
        {
          name: "bundled.warm.memory_search",
          run: () => runSync("node", [bundled.forgeBin, "memory", "search", "speed"], { cwd: ws.project, env: warmEnv }),
        },
      ]);
    } finally {
      await bundledDaemon.stop();
    }

    const unbundledDaemonProc = await startDaemon(unbundledDaemon, warmEnv, ws.project);
    let resultsUnbundled: Record<string, unknown>;
    try {
      resultsUnbundled = roundSamples(N, [
        {
          name: "unbundled.cold.issue_show",
          run: () => runSync("node", [unbundledBin, "issue", "show", ws.sampleIssueId], { cwd: ws.project, env: coldEnv }),
        },
        {
          name: "unbundled.warm.issue_show",
          run: () => runSync("node", [unbundledBin, "issue", "show", ws.sampleIssueId], { cwd: ws.project, env: warmEnv }),
        },
        {
          name: "unbundled.cold.help",
          run: () => runSync("node", [unbundledBin, "--help"], { cwd: ws.project, env: coldEnv }),
        },
      ]);
    } finally {
      await unbundledDaemonProc.stop();
    }

    emitBench("startup-core", {
      warmAndCold: resultsWarm,
      unbundled: resultsUnbundled,
    });
    expect(true).toBe(true);
  } finally {
    ws.dispose();
    bundled.dispose();
  }
}, 180_000);

test("bench writes bypassing daemon and stale daemon states", async () => {
  const bundled = await prepareBundledPackage();
  const ws = createWorkspace({
    forgeBin: bundled.forgeBin,
    issueCount: 20,
    memoryCount: 5,
  });
  try {
    const coldEnv = { ...ws.env, FORGE_DAEMON: "0" };
    const warmEnv = { ...ws.env, FORGE_DAEMON: "1" };

    const absentSamples: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const endpoint = daemonEndpoint(ws.device);
      rmSync(endpoint.keyPath, { force: true });
      rmSync(`${endpoint.keyPath}.launch`, { force: true });
      if (process.platform !== "win32") rmSync(endpoint.address, { force: true });
      const res = runSync(
        "node",
        [bundled.forgeBin, "issue", "show", ws.sampleIssueId],
        { cwd: ws.project, env: warmEnv },
      );
      absentSamples.push(res.ms);
      await Bun.sleep(100);
    }

    const endpoint = daemonEndpoint(ws.device);
    const staleKeySamples: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      rmSync(endpoint.address, { force: true });
      rmSync(`${endpoint.keyPath}.launch`, { force: true });
      writeFileSync(endpoint.keyPath, "a".repeat(64), { mode: 0o600 });
      const res = runSync(
        "node",
        [bundled.forgeBin, "issue", "show", ws.sampleIssueId],
        { cwd: ws.project, env: warmEnv },
      );
      staleKeySamples.push(res.ms);
    }
    rmSync(endpoint.keyPath, { force: true });
    rmSync(`${endpoint.keyPath}.launch`, { force: true });

    let staleSocketStats: unknown = null;
    if (process.platform !== "win32") {
      const staleSockSamples: number[] = [];
      for (let i = 0; i < 5; i += 1) {
        rmSync(endpoint.address, { force: true });
        rmSync(`${endpoint.keyPath}.launch`, { force: true });
        const srv = createServer();
        await new Promise<void>((res) => srv.listen(endpoint.address, res));
        await new Promise<void>((res) => srv.close(() => res()));
        writeFileSync(endpoint.keyPath, "b".repeat(64), { mode: 0o600 });
        const res = runSync(
          "node",
          [bundled.forgeBin, "issue", "show", ws.sampleIssueId],
          { cwd: ws.project, env: warmEnv },
        );
        staleSockSamples.push(res.ms);
      }
      staleSocketStats = summarize(staleSockSamples);
      rmSync(endpoint.address, { force: true });
      rmSync(endpoint.keyPath, { force: true });
    }

    const daemon = await startDaemon(bundled.daemonBin, warmEnv, ws.project);
    let writeResults: Record<string, unknown>;
    try {
      let createSeq = 0;
      let commentSeq = 0;
      let claimSeq = 0;
      writeResults = roundSamples(5, [
        {
          name: "write.issue_create.daemon_on",
          run: () => {
            createSeq += 1;
            return runSync(
              "node",
              [bundled.forgeBin, "issue", "create", "--input", JSON.stringify({ title: `on ${createSeq}` })],
              { cwd: ws.project, env: warmEnv },
            );
          },
        },
        {
          name: "write.issue_create.daemon_off",
          run: () => {
            createSeq += 1;
            return runSync(
              "node",
              [bundled.forgeBin, "issue", "create", "--input", JSON.stringify({ title: `off ${createSeq}` })],
              { cwd: ws.project, env: coldEnv },
            );
          },
        },
        {
          name: "write.issue_comment.daemon_on",
          run: () => {
            commentSeq += 1;
            return runSync(
              "node",
              [bundled.forgeBin, "issue", "comment", "--input", JSON.stringify({ id: ws.sampleIssueId, body: `c on ${commentSeq}` })],
              { cwd: ws.project, env: warmEnv },
            );
          },
        },
        {
          name: "write.issue_comment.daemon_off",
          run: () => {
            commentSeq += 1;
            return runSync(
              "node",
              [bundled.forgeBin, "issue", "comment", "--input", JSON.stringify({ id: ws.sampleIssueId, body: `c off ${commentSeq}` })],
              { cwd: ws.project, env: coldEnv },
            );
          },
        },
        {
          name: "write.issue_claim.daemon_on",
          run: () => {
            claimSeq += 1;
            const target = ws.sampleIssueId.replace(/\d+$/, String(claimSeq + 2));
            return runSync(
              "node",
              [bundled.forgeBin, "issue", "claim", target],
              { cwd: ws.project, env: { ...warmEnv, FORGE_SESSION: `s-on-${claimSeq}` } },
            );
          },
        },
        {
          name: "write.issue_claim.daemon_off",
          run: () => {
            claimSeq += 1;
            const target = ws.sampleIssueId.replace(/\d+$/, String(claimSeq + 2));
            return runSync(
              "node",
              [bundled.forgeBin, "issue", "claim", target],
              { cwd: ws.project, env: { ...coldEnv, FORGE_SESSION: `s-off-${claimSeq}` } },
            );
          },
        },
      ]);
    } finally {
      await daemon.stop();
    }

    emitBench("writes-and-stale", {
      daemonAbsent: summarize(absentSamples),
      staleKey: summarize(staleKeySamples),
      staleSocket: staleSocketStats,
      writes: writeResults,
    });
    expect(true).toBe(true);
  } finally {
    ws.dispose();
    bundled.dispose();
  }
}, 180_000);

test("bench 8 parallel commands daemon serial queue vs parallel cold", async () => {
  const bundled = await prepareBundledPackage();
  const ws = createWorkspace({
    forgeBin: bundled.forgeBin,
    issueCount: 20,
    memoryCount: 5,
  });
  try {
    const coldEnv = { ...ws.env, FORGE_DAEMON: "0" };
    const warmEnv = { ...ws.env, FORGE_DAEMON: "1" };
    const daemon = await startDaemon(bundled.daemonBin, warmEnv, ws.project);
    try {
      runSync("node", [bundled.forgeBin, "issue", "show", ws.sampleIssueId], {
        cwd: ws.project,
        env: warmEnv,
      });

      const burst = async (args: readonly string[], env: Record<string, string>) => {
        const started = performance.now();
        const replies = await Promise.all(
          Array.from({ length: 8 }, () =>
            runAsync("node", [bundled.forgeBin, ...args], { cwd: ws.project, env }),
          ),
        );
        const wallMs = Number((performance.now() - started).toFixed(2));
        return {
          wallMs,
          perCmd: summarize(replies.map((r) => r.ms)),
          exitCodes: replies.map((r) => r.exitCode),
        };
      };

      const warmShow: unknown[] = [];
      const coldShow: unknown[] = [];
      const warmList: unknown[] = [];
      const coldList: unknown[] = [];
      for (let i = 0; i < 3; i += 1) {
        warmShow.push(await burst(["issue", "show", ws.sampleIssueId], warmEnv));
        coldShow.push(await burst(["issue", "show", ws.sampleIssueId], coldEnv));
        warmList.push(await burst(["issue", "list"], warmEnv));
        coldList.push(await burst(["issue", "list"], coldEnv));
      }

      emitBench("parallel-8x", {
        warmShow,
        coldShow,
        warmList,
        coldList,
      });
      expect(true).toBe(true);
    } finally {
      await daemon.stop();
    }
  } finally {
    ws.dispose();
    bundled.dispose();
  }
}, 180_000);
