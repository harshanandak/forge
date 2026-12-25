import { expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { resolve } from "node:path";
import { selectCloud } from "../../../src/assembly/cloud-authority.ts";
import { CLOUD_REPLY_REFRESH_ACTOR } from "../../../src/assembly/cloud-refresher.ts";
import type { ProcessHandoffPort } from "../../../src/ports/process-handoff.ts";
import type { InvocationRequest } from "../../../src/generated/types.ts";
import {
  openReplyCache,
  replyCachePath,
} from "../../../src/adapters/store-sqlite/reply-cache.ts";
import { createProcessPort } from "../../../src/adapters/process/index.ts";
import type { CloudRequestInit } from "../../../src/adapters/http/index.ts";
import * as fx from "../cloud-fixture.ts";
import { cloudRig, SHOW } from "./fixture.ts";

setDefaultTimeout(60_000);

const wait = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

const loopbackFetch = (
  input: string,
  init: CloudRequestInit,
): Promise<Response> =>
  new Promise((resolveResponse, reject) => {
    const url = new URL(String(input));
    const headers = init.headers;
    const outgoing = httpsRequest(
      url,
      {
        method: init.method,
        headers,
        rejectUnauthorized: false,
      },
      (incoming) => {
        const chunks: Buffer[] = [];
        incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
        incoming.on("end", () => {
          const responseHeaders = new Headers();
          for (const [name, value] of Object.entries(incoming.headers))
            if (typeof value === "string") responseHeaders.set(name, value);
          resolveResponse(
            new Response(Buffer.concat(chunks), {
              status: incoming.statusCode ?? 500,
              headers: responseHeaders,
            }),
          );
        });
      },
    );
    outgoing.on("error", reject);
    if (init.body !== undefined) outgoing.write(init.body);
    outgoing.end();
  });

function linuxStats(pid: number): { rssBytes: number; threads: number } {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const rssKb = Number(/VmRSS:\s*(\d+) kB/.exec(status)?.[1]);
    return {
      rssBytes: Number.isFinite(rssKb) ? rssKb * 1024 : -1,
      threads: readdirSync(`/proc/${pid}/task`).length,
    };
  } catch {
    return { rssBytes: -1, threads: -1 };
  }
}

function cacheBytes(path: string): number {
  return ["", "-wal", "-shm"].reduce(
    (total, suffix) =>
      total + (existsSync(path + suffix) ? statSync(path + suffix).size : 0),
    0,
  );
}

test("measurements: one hundred warm agent reads while the hidden refresher keeps the cache fresh", async () => {
  const f = await cloudRig(
    resolve(import.meta.dirname, "../../../dist/bin/forge.js"),
  );
  const children: {
    process: ReturnType<typeof spawn>;
    started: Promise<void>;
    exited: Promise<void>;
    spawned: boolean;
  }[] = [];
  try {
    const env = {
      ...f.env,
      FORGE_CLOUD_REPLY_REFRESH_DISABLE: "0",
    };
    const handoff: ProcessHandoffPort = {
      start: (executable, argv, options) => {
        let resolveStart!: () => void;
        let rejectStart!: (reason?: unknown) => void;
        const started = new Promise<void>((resolve, reject) => {
          resolveStart = resolve;
          rejectStart = reject;
        });
        const child = spawn(executable.path, [...argv], {
          cwd: options.cwd,
          env: { ...options.env },
          detached: true,
          stdio: "ignore",
          shell: false,
          windowsHide: true,
        });
        const entry = {
          process: child,
          started,
          exited: new Promise<void>((resolve) =>
            child.once("exit", () => resolve()),
          ),
          spawned: false,
        };
        children.push(entry);
        child.once("error", rejectStart);
        child.once("spawn", () => {
          entry.spawned = true;
          child.unref();
          resolveStart();
        });
        return started;
      },
    };
    const node = createProcessPort().resolve("node", env);
    if (node.kind !== "resolved") throw new Error("node is unavailable");
    const runtime = {
      deadline: () => ({ remaining: () => 5000 }),
      preflight: (request: InvocationRequest) => ({
        request,
        context: { variant: "project" },
        config: {},
        block: {
          manifest: { id: "forge/work" },
          shipped: true,
          validate: () => true,
        },
        operation: {
          declaredOp: request.op,
          declaration: { output: "schemas/TrackerItem.json" },
        },
      }),
    };
    const select = () => {
      const request: InvocationRequest = {
        schemaVersion: "forge.invocation/1",
        requestId: randomUUID(),
        op: "issue.show",
        input: SHOW.input,
        caller: "agent",
        context: { actor: { kind: "agent", id: "measure-read" } },
      };
      return selectCloud(
        {
          root: f.root,
          deviceRoot: f.env.FORGE_DEVICE_ROOT ?? "",
          scope: () => {},
          env,
          cloud: { fetch: loopbackFetch },
          refresher: {
            handoff,
            executable: node.path,
            entrypoint: resolve(
              import.meta.dirname,
              "../../../dist/bin/cloud-reply-refresher.js",
            ),
          },
        },
        runtime as never,
        request,
        undefined,
        undefined,
        { cacheReplies: true },
      );
    };
    await select();
    await wait(300);
    const requestsBy = (id: string) =>
      f.requests.filter(
        (call) =>
          (call.body as { context?: { actor?: { id?: string } } })?.context
            ?.actor?.id === id,
      ).length;
    const before = requestsBy("measure-read");
    const durations: number[] = [];
    for (let n = 0; n < 100; n += 1) {
      const started = performance.now();
      await select();
      durations.push(performance.now() - started);
    }
    const foreground = requestsBy("measure-read");
    const foregroundDuringWarmReads = foreground - before;
    const refreshDeadline = performance.now() + 30_000;
    while (
      requestsBy(CLOUD_REPLY_REFRESH_ACTOR) === 0 &&
      performance.now() < refreshDeadline
    ) {
      await select();
      await wait(50);
    }
    const pid = children.at(-1)?.process.pid;
    const stats =
      pid === undefined ? { rssBytes: -1, threads: -1 } : linuxStats(pid);
    const key = {
      origin: f.origin,
      identity: fx.PROJECT_ID,
      project: fx.PROJECT,
    };
    const diskBytes = cacheBytes(replyCachePath(String(f.env.HOME), key));
    const background = requestsBy(CLOUD_REPLY_REFRESH_ACTOR);
    const cache = await openReplyCache(String(f.env.HOME), key);
    if (cache === undefined) throw new Error("reply cache did not open");
    const rowReads: number[] = [];
    try {
      for (let n = 0; n < 100; n += 1) {
        const started = performance.now();
        cache.read(SHOW.op, JSON.stringify(SHOW.input), Date.now());
        rowReads.push(performance.now() - started);
      }
    } finally {
      cache.close();
    }
    durations.sort((a, b) => a - b);
    rowReads.sort((a, b) => a - b);
    const p95 = durations[Math.floor(durations.length * 0.95)]!;
    const rowP95 = rowReads[Math.floor(rowReads.length * 0.95)]!;
    console.log(
      `reply-refresher measurements: p95=${p95.toFixed(3)}ms cacheReadP95=${rowP95.toFixed(3)}ms rssBytes=${stats.rssBytes} threads=${stats.threads} diskBytes=${diskBytes} foregroundCloudRequestsPer100=${foregroundDuringWarmReads} backgroundCloudRequests=${background}`,
    );
    expect(foregroundDuringWarmReads).toBe(0);
    expect(foreground).toBe(1);
    expect(background).toBeGreaterThan(0);
    if (stats.rssBytes >= 0)
      expect(stats.rssBytes).toBeLessThan(100 * 1024 * 1024);
  } finally {
    await Promise.allSettled(children.map((entry) => entry.started));
    await Promise.all(
      children.map(async (entry) => {
        if (!entry.spawned) return;
        entry.process.kill();
        await entry.exited;
      }),
    );
    await f.close();
  }
}, 60_000);
