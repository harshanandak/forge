import { expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { resolve } from "node:path";
import { selectCloud } from "../../../src/assembly/cloud-authority.ts";
import { CLOUD_REPLY_REFRESH_ACTOR } from "../../../src/assembly/cloud-refresher.ts";
import { CLOUD_REPLY_FRESH_MS } from "../../../src/assembly/cloud-reply-reads.ts";
import type { ProcessHandoffPort } from "../../../src/ports/process-handoff.ts";
import type { InvocationRequest } from "../../../src/generated/types.ts";
import {
  openReplyCache,
  replyCachePath,
} from "../../../src/adapters/store-sqlite/reply-cache.ts";
import { createProcessPort } from "../../../src/adapters/process/index.ts";
import type { CloudRequestInit } from "../../../src/ports/cloud-http.ts";
import * as fx from "../cloud-fixture.ts";
import { cloudRig, ISSUE, refuse, SHOW } from "./fixture.ts";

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

const MEMORY_LIMIT_BYTES = 100 * 1024 * 1024;
const NO_STATS = { rssBytes: -1, peakRssBytes: -1, threads: -1 };

function linuxStats(pid: number): typeof NO_STATS {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const bytes = (field: string) => {
      const kb = Number(
        new RegExp(`^${field}:\\s*(\\d+) kB`, "m").exec(status)?.[1],
      );
      return Number.isFinite(kb) ? kb * 1024 : -1;
    };
    return {
      rssBytes: bytes("VmRSS"),
      peakRssBytes: bytes("VmHWM"),
      threads: readdirSync(`/proc/${pid}/task`).length,
    };
  } catch {
    return NO_STATS;
  }
}

function expectWithinMemoryLimit(stats: typeof NO_STATS): void {
  if (stats.peakRssBytes >= 0)
    expect(stats.peakRssBytes).toBeLessThan(MEMORY_LIMIT_BYTES);
}

function cacheBytes(path: string): number {
  return ["", "-wal", "-shm"].reduce(
    (total, suffix) =>
      total + (existsSync(path + suffix) ? statSync(path + suffix).size : 0),
    0,
  );
}

test("measurements: one hundred warm agent reads while the hidden refresher keeps the cache fresh", async () => {
  let refreshReplies = 0;
  let warmAt: number | undefined;
  const measured = Promise.withResolvers<void>();
  const f = await cloudRig(
    resolve(import.meta.dirname, "../../../dist/bin/forge.js"),
    async (seen) => {
      const body = seen.body as
        { op?: string; context?: { actor?: { id?: string } } } | undefined;
      if (body?.op !== SHOW.op) return refuse("UNKNOWN_COMMAND", 404);
      const isRefresh = body.context?.actor?.id === CLOUD_REPLY_REFRESH_ACTOR;
      if (isRefresh && warmAt !== undefined) await measured.promise;
      const result = isRefresh
        ? { ...ISSUE, revision: ISSUE.revision + ++refreshReplies }
        : ISSUE;
      return {
        status: 200,
        body: {
          ok: true,
          op: SHOW.op,
          status: "OK",
          result,
          warnings: [],
        },
      };
    },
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
          declaration: { output: "schemas/TrackerItem.json", effects: [] },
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
          cloud: { fetch: loopbackFetch, now: () => warmAt ?? Date.now() },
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
    const requestsBy = (id: string) =>
      f.requests.filter(
        (call) =>
          (call.body as { context?: { actor?: { id?: string } } })?.context
            ?.actor?.id === id,
      ).length;
    const key = {
      origin: f.origin,
      identity: fx.PROJECT_ID,
      project: fx.PROJECT,
    };
    await select();
    expect(requestsBy("measure-read")).toBe(1);
    const cache = await openReplyCache(
      { deviceRoot: String(f.env.FORGE_DEVICE_ROOT) },
      key,
    );
    if (cache === undefined) throw new Error("reply cache did not open");
    const durations: number[] = [];
    const rowReads: number[] = [];
    let foregroundDuringWarmReads = 0;
    let background = 0;
    try {
      const refreshedRowInCache = () => {
        const row = cache.read(SHOW.op, JSON.stringify(SHOW.input), 0);
        if (row === undefined) return false;
        const now = Date.now();
        const age = now - row.fetchedAt;
        if (age < 0 || age >= CLOUD_REPLY_FRESH_MS) return false;
        const parsed = JSON.parse(row.result) as { revision?: unknown };
        if (
          typeof parsed.revision !== "number" ||
          parsed.revision <= ISSUE.revision
        )
          return false;
        warmAt = now;
        return true;
      };
      const refreshDeadline = performance.now() + 30_000;
      let refreshed = false;
      while (performance.now() < refreshDeadline) {
        if (
          requestsBy(CLOUD_REPLY_REFRESH_ACTOR) > 0 &&
          refreshedRowInCache()
        ) {
          refreshed = true;
          break;
        }
        await select();
        if (
          requestsBy(CLOUD_REPLY_REFRESH_ACTOR) > 0 &&
          refreshedRowInCache()
        ) {
          refreshed = true;
          break;
        }
        await wait(50);
      }
      if (!refreshed)
        throw new Error(
          `reply refresher did not store a refreshed row within 30000ms (backgroundRequests=${requestsBy(CLOUD_REPLY_REFRESH_ACTOR)})`,
        );
      const before = requestsBy("measure-read");
      for (let n = 0; n < 100; n += 1) {
        const started = performance.now();
        await select();
        durations.push(performance.now() - started);
      }
      const foreground = requestsBy("measure-read");
      foregroundDuringWarmReads = foreground - before;
      background = requestsBy(CLOUD_REPLY_REFRESH_ACTOR);
      for (let n = 0; n < 100; n += 1) {
        const started = performance.now();
        cache.read(SHOW.op, JSON.stringify(SHOW.input), Date.now());
        rowReads.push(performance.now() - started);
      }
    } finally {
      cache.close();
    }
    const pid = children.at(-1)?.process.pid;
    const stats = pid === undefined ? NO_STATS : linuxStats(pid);
    const diskBytes = cacheBytes(
      replyCachePath({ deviceRoot: String(f.env.FORGE_DEVICE_ROOT) }, key),
    );
    durations.sort((a, b) => a - b);
    rowReads.sort((a, b) => a - b);
    const p95 = durations[Math.floor(durations.length * 0.95)]!;
    const rowP95 = rowReads[Math.floor(rowReads.length * 0.95)]!;
    console.log(
      `reply-refresher measurements: p95=${p95.toFixed(3)}ms cacheReadP95=${rowP95.toFixed(3)}ms rssBytes=${stats.rssBytes} peakRssBytes=${stats.peakRssBytes} threads=${stats.threads} diskBytes=${diskBytes} foregroundCloudRequestsPer100=${foregroundDuringWarmReads} backgroundCloudRequests=${background}`,
    );
    expect(foregroundDuringWarmReads).toBe(0);
    expect(background).toBeGreaterThan(0);
    expectWithinMemoryLimit(stats);
  } finally {
    measured.resolve();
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

test.skipIf(process.platform !== "linux")(
  "the memory limit refuses a process that went over it and then freed the memory",
  async () => {
    const node = createProcessPort().resolve("node", {
      PATH: process.env.PATH ?? "",
    });
    if (node.kind !== "resolved") throw new Error("node is unavailable");
    const child = spawn(
      node.path,
      [
        "--expose-gc",
        "-e",
        `let held = Buffer.alloc(${MEMORY_LIMIT_BYTES}, 1); held = undefined; gc(); process.stdout.write("freed"); setInterval(() => {}, 1000);`,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    const exited = new Promise<void>((done) =>
      child.once("exit", () => done()),
    );
    try {
      await new Promise<void>((ready, failed) => {
        child.stdout.once("data", () => ready());
        child.once("error", failed);
        child.once("exit", () => failed(new Error("node stopped early")));
      });
      const stats = linuxStats(child.pid!);
      expect(stats.rssBytes).toBeGreaterThan(0);
      expect(() => expectWithinMemoryLimit(stats)).toThrow();
    } finally {
      child.kill();
      await exited;
    }
  },
  60_000,
);
