import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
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

test("bench 20 vs 5000 issues cold and warm daemon", async () => {
  const bundled = await prepareBundledPackage();
  const wsSmall = createWorkspace({
    forgeBin: bundled.forgeBin,
    issueCount: 20,
    memoryCount: 20,
  });
  const wsLarge = createWorkspace({
    forgeBin: bundled.forgeBin,
    issueCount: 5000,
    memoryCount: 500,
  });
  try {
    const verifyLarge = runSync(
      "node",
      [bundled.forgeBin, "issue", "show", wsLarge.lastIssueId, "--json"],
      { cwd: wsLarge.project, env: { ...wsLarge.env, FORGE_DAEMON: "0" } },
    );
    const verifyList = runSync(
      "node",
      [bundled.forgeBin, "issue", "list", "--limit", "5", "--json"],
      { cwd: wsLarge.project, env: { ...wsLarge.env, FORGE_DAEMON: "0" } },
    );
    const verifiedLarge = {
      showExit: verifyLarge.exitCode,
      lastIssueId: wsLarge.lastIssueId,
      listExit: verifyList.exitCode,
      listTruncated: verifyList.exitCode === 0
        ? (JSON.parse(verifyList.stdout) as { result?: { truncated?: boolean } }).result?.truncated ?? null
        : null,
      listCount: verifyList.exitCode === 0
        ? (JSON.parse(verifyList.stdout) as { result?: { items?: unknown[] } }).result?.items?.length ?? null
        : null,
    };

    const runStore = async (ws: typeof wsSmall) => {
      const coldEnv = { ...ws.env, FORGE_DAEMON: "0" };
      const warmEnv = { ...ws.env, FORGE_DAEMON: "1" };
      const daemon = await startDaemon(bundled.daemonBin, warmEnv, ws.project);
      try {
        return roundSamples(5, [
          {
            name: "cold.issue_show",
            run: () => runSync("node", [bundled.forgeBin, "issue", "show", ws.sampleIssueId], { cwd: ws.project, env: coldEnv, timeoutMs: 30_000 }),
          },
          {
            name: "warm.issue_show",
            run: () => runSync("node", [bundled.forgeBin, "issue", "show", ws.sampleIssueId], { cwd: ws.project, env: warmEnv, timeoutMs: 30_000 }),
          },
          {
            name: "cold.issue_list_50",
            run: () => runSync("node", [bundled.forgeBin, "issue", "list", "--limit", "50"], { cwd: ws.project, env: coldEnv, timeoutMs: 30_000 }),
          },
          {
            name: "warm.issue_list_50",
            run: () => runSync("node", [bundled.forgeBin, "issue", "list", "--limit", "50"], { cwd: ws.project, env: warmEnv, timeoutMs: 30_000 }),
          },
          {
            name: "cold.issue_ready",
            run: () => runSync("node", [bundled.forgeBin, "issue", "ready"], { cwd: ws.project, env: coldEnv, timeoutMs: 30_000 }),
          },
          {
            name: "warm.issue_ready",
            run: () => runSync("node", [bundled.forgeBin, "issue", "ready"], { cwd: ws.project, env: warmEnv, timeoutMs: 30_000 }),
          },
          {
            name: "cold.memory_search",
            run: () => runSync("node", [bundled.forgeBin, "memory", "search", "speed"], { cwd: ws.project, env: coldEnv, timeoutMs: 30_000 }),
          },
          {
            name: "warm.memory_search",
            run: () => runSync("node", [bundled.forgeBin, "memory", "search", "speed"], { cwd: ws.project, env: warmEnv, timeoutMs: 30_000 }),
          },
        ]);
      } finally {
        await daemon.stop();
      }
    };

    const small = await runStore(wsSmall);
    const large = await runStore(wsLarge);
    emitBench("scale-5000", {
      verifiedLarge,
      small20Issues20Mem: small,
      large5000Issues500Mem: large,
    });
    expect(verifyLarge.exitCode).toBe(0);
    expect(verifiedLarge.listTruncated).toBe(true);
    expect(verifiedLarge.listCount).toBe(5);
  } finally {
    wsSmall.dispose();
    wsLarge.dispose();
    bundled.dispose();
  }
}, 240_000);

test("bench hook calls and child spawn amplification", async () => {
  const bundled = await prepareBundledPackage();
  const recDir = mkdtempSync(join(tmpdir(), "f10hrec-"));
  const recorder = writeRecorderScript(recDir);
  const wsSmall = createWorkspace({
    forgeBin: bundled.forgeBin,
    issueCount: 20,
    memoryCount: 5,
    includeAgentConfig: true,
  });
  const wsMed = createWorkspace({
    forgeBin: bundled.forgeBin,
    issueCount: 200,
    memoryCount: 5,
    includeAgentConfig: true,
  });
  const wsLarge = createWorkspace({
    forgeBin: bundled.forgeBin,
    issueCount: 5000,
    memoryCount: 5,
    includeAgentConfig: true,
  });
  try {
    const preToolPayload = JSON.stringify({
      session_id: "hook-s1",
      tool_name: "Edit",
      tool_input: { file_path: "target.txt" },
      cwd: wsSmall.project,
    });
    const sessionPayload = (cwd: string, sid: string) =>
      JSON.stringify({ session_id: sid, cwd });

    const preToolSamples: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      const res = runSync("node", [bundled.forgeBin, "--hook", "hook.pre-tool-use"], {
        cwd: wsSmall.project,
        env: { ...wsSmall.env, FORGE_DAEMON: "0" },
        input: preToolPayload,
      });
      if (i > 0) preToolSamples.push(res.ms);
    }

    const daemon = await startDaemon(bundled.daemonBin, { ...wsSmall.env, FORGE_DAEMON: "1" }, wsSmall.project);
    const preToolWithDaemon: number[] = [];
    try {
      for (let i = 0; i < 6; i += 1) {
        const res = runSync("node", [bundled.forgeBin, "--hook", "hook.pre-tool-use"], {
          cwd: wsSmall.project,
          env: { ...wsSmall.env, FORGE_DAEMON: "1" },
          input: preToolPayload,
        });
        if (i > 0) preToolWithDaemon.push(res.ms);
      }
    } finally {
      await daemon.stop();
    }

    const measureSessionStart = (ws: typeof wsSmall, label: string, timeoutMs: number) => {
      const res = runSync(
        "node",
        ["--import", pathToFileURL(recorder).href, bundled.forgeBin, "--hook", "hook.session-start"],
        {
          cwd: ws.project,
          env: { ...ws.env, FORGE_DAEMON: "0" },
          input: sessionPayload(ws.project, `sid-${label}`),
          timeoutMs,
        },
      );
      return {
        ms: Number(res.ms.toFixed(2)),
        exitCode: res.exitCode,
        timedOut: res.timedOut,
        recorder: parseRecorder(res.stderr) ?? null,
      };
    };

    emitBench("hooks", {
      preToolUseCold: summarize(preToolSamples),
      preToolUseWithDaemonRunning: summarize(preToolWithDaemon),
      sessionStart20: measureSessionStart(wsSmall, "20", 30_000),
      sessionStart200: measureSessionStart(wsMed, "200", 30_000),
      sessionStart5000: measureSessionStart(wsLarge, "5000", 15_000),
    });
    expect(true).toBe(true);
  } finally {
    wsSmall.dispose();
    wsMed.dispose();
    wsLarge.dispose();
    rmSync(recDir, { recursive: true, force: true });
    bundled.dispose();
  }
}, 180_000);

test("bench mcp stdio startup and first vs warm tool calls", async () => {
  const bundled = await prepareBundledPackage();
  const wsSmall = createWorkspace({
    forgeBin: bundled.forgeBin,
    issueCount: 20,
    memoryCount: 20,
  });
  const wsLarge = createWorkspace({
    forgeBin: bundled.forgeBin,
    issueCount: 5000,
    memoryCount: 500,
  });
  try {
    const measureMcp = async (ws: typeof wsSmall) => {
      const spawnStart = performance.now();
      const child = spawn("node", [bundled.forgeBin, "--mcp"], {
        cwd: ws.project,
        env: { ...ws.env, FORGE_DAEMON: "1" },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      const lines = createInterface({ input: child.stdout });
      const iter = lines[Symbol.asyncIterator]();
      const held = new Map<number, Record<string, unknown>>();
      let nextId = 0;
      const reply = async (id: number) => {
        const hit = held.get(id);
        if (hit !== undefined) {
          held.delete(id);
          return hit;
        }
        while (true) {
          const item = await iter.next();
          if (item.done) throw new Error("MCP closed early");
          const msg = JSON.parse(item.value) as Record<string, unknown>;
          if (msg.id === id) return msg;
          if (typeof msg.id === "number") held.set(msg.id, msg);
        }
      };
      const rpc = async (method: string, params: Record<string, unknown> = {}) => {
        const id = ++nextId;
        const t0 = performance.now();
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        const msg = await reply(id);
        return {
          ms: Number((performance.now() - t0).toFixed(2)),
          bytes: Buffer.byteLength(JSON.stringify(msg), "utf8"),
          error: msg.error ?? null,
        };
      };
      try {
        const init = await rpc("initialize", {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "bench-10wh", version: "1.0.0" },
        });
        const initTotalMs = Number((performance.now() - spawnStart).toFixed(2));
        child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
        const list = await rpc("tools/list", {});
        const firstShow = await rpc("tools/call", {
          name: "issue_show",
          arguments: { id: ws.sampleIssueId },
        });
        const firstList = await rpc("tools/call", {
          name: "issue_list",
          arguments: { limit: 50 },
        });
        const firstReady = await rpc("tools/call", {
          name: "issue_ready",
          arguments: {},
        });
        const warmShow: number[] = [];
        const warmList: number[] = [];
        const warmReady: number[] = [];
        for (let i = 0; i < 10; i += 1) {
          warmShow.push((await rpc("tools/call", { name: "issue_show", arguments: { id: ws.sampleIssueId } })).ms);
          warmList.push((await rpc("tools/call", { name: "issue_list", arguments: { limit: 50 } })).ms);
          warmReady.push((await rpc("tools/call", { name: "issue_ready", arguments: {} })).ms);
        }
        return {
          initTotalMs,
          initRttMs: init.ms,
          toolsListMs: list.ms,
          toolsListBytes: list.bytes,
          firstShow,
          firstList,
          firstReady,
          warmShow: summarize(warmShow),
          warmList: summarize(warmList),
          warmReady: summarize(warmReady),
        };
      } finally {
        child.stdin.end();
        lines.close();
        await Promise.race([
          once(child, "exit"),
          new Promise((res) => setTimeout(res, 2000)),
        ]);
        if (child.exitCode === null) child.kill();
      }
    };

    emitBench("mcp-stdio", {
      small20: await measureMcp(wsSmall),
      large5000: await measureMcp(wsLarge),
    });
    expect(true).toBe(true);
  } finally {
    wsSmall.dispose();
    wsLarge.dispose();
    bundled.dispose();
  }
}, 180_000);
