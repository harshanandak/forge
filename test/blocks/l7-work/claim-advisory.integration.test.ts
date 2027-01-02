import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ResultEnvelope } from "../../../src/generated/types.ts";
import { advisoryProject, laneCli } from "./lane-repository-fixture.ts";

const dataModule = (source: string) =>
  `data:text/javascript,${encodeURIComponent(source)}`;
const built = (path: string) =>
  new URL(`../../../dist/src/${path}.js`, import.meta.url).href;

function claimPreload(mode: string, report: string) {
  const failed = mode === "kill returns false" || mode === "kill throws late";
  const stalls = failed || mode === "stalls" || mode === "too late to launch";
  const backward = mode === "finishes across a backward wall-clock step";
  const chunkExpiry = mode === "expires between registry read chunks";
  const resolver = built("adapters/process/resolve");
  const proof = dataModule(`
    export * from ${JSON.stringify(resolver)};
    export const canProveAdvisoryGit = () => ${mode !== "cannot run here"};
    export async function proveAdvisoryGit(executable) {
      if (${JSON.stringify(mode)} === "throws") throw new Error("Advisory failed");
      if (${stalls || backward || chunkExpiry || mode === "finishes across a wall-clock step" || mode === "malformed registry"})
        return { executable, unchanged: () => true };
    }
  `);
  const spawn = dataModule(`
    import { spawn as realSpawn } from "node:child_process";
    import { EventEmitter } from "node:events";
    import { PassThrough } from "node:stream";
    export function spawn(file, args, options) {
      if (!${stalls} || !globalThis.claimed || !args.includes("--absolute-git-dir"))
        return realSpawn(file, args, options);
      const reference = ${failed} ? setInterval(() => {}, 1000) : undefined;
      if (reference) globalThis.releaseUnexpectedReference = () => {
        clearInterval(reference);
        globalThis.missedCutoff = true;
      };
      const child = Object.assign(new EventEmitter(), {
        pid: 2147483647, exitCode: null, signalCode: null,
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        unref() {
          globalThis.released = true;
          clearInterval(reference);
          globalThis.releaseUnexpectedReference = undefined;
        },
      });
      globalThis.advisoryChild = child;
      queueMicrotask(() => globalThis.expireAdvisory());
      return child;
    }
  `);
  const runner = built("adapters/process/run");
  const runOnPosix = dataModule(`
    export * from ${JSON.stringify(runner)};
    import { runProcess as run } from ${JSON.stringify(runner)};
    export function runProcess(file, args, options, platform, config) {
      if (globalThis.claimed && args.includes("--absolute-git-dir"))
        return run(file, args, options, "linux", config).catch((error) => {
          if (globalThis.lateFailure) throw new AggregateError([
            new AggregateError([error, Error("x".repeat(3000))]),
          ]);
          throw error;
        });
      return run(file, args, options, platform, config);
    }
  `);
  const fsAdapter = built("adapters/fs/clone-files");
  const cleanupFault = dataModule(`
    export * from ${JSON.stringify(fsAdapter)};
    import { createCloneFilesLease as open } from ${JSON.stringify(fsAdapter)};
    import { ProcessSpawnError } from ${JSON.stringify(built("adapters/process/errors"))};
    export function createCloneFilesLease(options) {
      const lease = open(options);
      if (!globalThis.claimed) return lease;
      return { ...lease, close() {
        lease.close();
        throw new AggregateError([new AggregateError([
          new ProcessSpawnError("TREE_KILL_FAILED", "stop unconfirmed", undefined,
            { pid: 1234, groupConfirmed: false, leaderExited: false }),
        ])]);
      } };
    }
  `);
  return dataModule(`
    import { registerHooks, syncBuiltinESMExports } from "node:module";
    import fs, { writeFileSync } from "node:fs";
    import timers from "node:timers/promises";
    const mode = ${JSON.stringify(mode)};
    globalThis.lateFailure = mode === "kill throws late";
    let elapsed = 0;
    let remaining;
    let cleanupSleeps = 0;
    let wallOffset = 0;
    let stepped = false;
    let chunks = 0;
    const wallNow = Date.now;
    Date.now = () => {
      const sampled = wallNow() + wallOffset;
      if (${backward} && globalThis.claimed && !stepped &&
          /at (Object.select|readWorkMap) /.test(new Error().stack)) {
        stepped = true;
        wallOffset = -30_000;
      }
      if (chunks > 0) wallOffset++;
      return sampled;
    };
    Object.defineProperty(performance, "now", { value: () => elapsed });
    if (${chunkExpiry}) {
      const read = fs.readSync;
      fs.readSync = (fd, buffer, offset, length, position) => {
        if (!globalThis.claimed || !new Error().stack.includes("at readBytes ("))
          return read(fd, buffer, offset, length, position);
        const bytes = read(fd, buffer, offset, 1, position);
        chunks++;
        elapsed = 5000;
        return bytes;
      };
    }
    const timeout = timers.setTimeout;
    timers.setTimeout = (ms, value, options) => {
      if (globalThis.advisoryChild && value === undefined) {
        cleanupSleeps++;
        return new Promise((resolve) => setImmediate(() => {
          elapsed += ms;
          resolve();
        }));
      }
      if (!${stalls} || value?.warnings?.[0]?.code !== "WORK_FILE_MAP_INCOMPLETE")
        return timeout(ms, value, options);
      remaining = ms;
      return new Promise((resolve) => {
        globalThis.expireAdvisory = () => {
          elapsed = globalThis.lateFailure ? 4900 : elapsed + ms;
          resolve(value);
        };
      });
    };
    syncBuiltinESMExports();
    const schedule = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...args) => {
      if (!${failed} || !globalThis.advisoryChild ||
          !new Error().stack.includes("at within (")) return schedule(fn, ms, ...args);
      return schedule(() => {
        elapsed += ms;
        fn(...args);
      }, 0);
    };
    const kill = process.kill;
    let stopped = false;
    function exitChild() {
      const child = globalThis.advisoryChild;
      if (!child || child.signalCode) return;
      child.signalCode = "SIGKILL";
      child.emit("exit", null, "SIGKILL");
      setImmediate(() => child.emit("close"));
      writeFileSync(${JSON.stringify(report + ".reaped")}, child.signalCode);
    }
    process.kill = (pid, signal) => {
      if (pid !== -globalThis.advisoryChild?.pid) return kill(pid, signal);
      if (mode === "kill returns false") return false;
      if (globalThis.lateFailure) throw new Error("x".repeat(3000));
      if (stopped) throw Object.assign(new Error("Group gone"), { code: "ESRCH" });
      if (signal === "SIGKILL") {
        stopped = true;
        setImmediate(exitChild);
      }
      return true;
    };
    const write = process.stdout.write;
    process.stdout.write = function(...args) {
      if (globalThis.releaseUnexpectedReference)
        setImmediate(globalThis.releaseUnexpectedReference).unref();
      writeFileSync(${JSON.stringify(report)}, JSON.stringify({
        remaining, elapsed, started: Boolean(globalThis.advisoryChild), stopped,
        stepped, chunks,
      }));
      return write.apply(this, args);
    };
    process.once("exit", () => {
      const child = globalThis.advisoryChild;
      writeFileSync(${JSON.stringify(report + ".exit")}, JSON.stringify({
        elapsed, cleanupSleeps,
        released: Boolean(globalThis.released),
        missedCutoff: Boolean(globalThis.missedCutoff),
        pipesClosed: child && [child.stdin, child.stdout, child.stderr].every(pipe => pipe.destroyed),
        reaped: globalThis.advisoryChild?.signalCode === "SIGKILL",
      }));
    });
    const shim = ${JSON.stringify(proof)};
    const runOnPosix = ${JSON.stringify(runOnPosix)};
    registerHooks({ resolve(specifier, context, next) {
      const found = next(specifier, context);
      if (found.url === ${JSON.stringify(resolver)} && context.parentURL !== shim)
        return { ...found, url: shim };
      if (mode === "malformed registry" && found.url === ${JSON.stringify(fsAdapter)} &&
          context.parentURL !== ${JSON.stringify(cleanupFault)})
        return { ...found, url: ${JSON.stringify(cleanupFault)} };
      if (${stalls} && found.url === ${JSON.stringify(runner)} &&
          context.parentURL !== runOnPosix)
        return { ...found, url: runOnPosix };
      if (found.url === "node:child_process" &&
          context.parentURL === ${JSON.stringify(built("adapters/process/process-tree"))})
        return { ...found, url: ${JSON.stringify(spawn)}, format: "module" };
      return found;
    } });
    const { nodeRunIsolation } = await import(${JSON.stringify(built("adapters/node-runtime/isolation"))});
    const open = nodeRunIsolation.open;
    nodeRunIsolation.open = async (...args) => {
      const opened = await open(...args);
      if (!opened.ok) return opened;
      const { run } = opened.handle.value;
      return { ...opened, handle: { ...opened.handle, value: {
        run(options) {
          if (mode === "finishes across a wall-clock step" && globalThis.claimed && !stepped) {
            wallOffset = 30_000;
            stepped = true;
          }
          return run(options);
        },
      } } };
    };
    const { Runtime } = await import(${JSON.stringify(built("core/runtime/index"))});
    const invoke = Runtime.prototype.invoke;
    Runtime.prototype.invoke = async function(request, ...rest) {
      const result = await invoke.call(this, request, ...rest);
      if (request.op === "issue.claim" && result.ok) {
        globalThis.claimed = true;
        elapsed = mode === "too late to launch" ? 4999
          : mode === "cannot run here" ? 5001
          : ${backward || chunkExpiry || mode === "malformed registry"} || mode === "finishes across a wall-clock step" ? 1000 : 4000;
      }
      if (mode === "finishes across a wall-clock step" && request.op === "issue.links" && result.ok) {
        wallOffset = 30_000;
        elapsed = 1500;
      }
      return result;
    };
  `);
}

for (const [mode, reason] of [
  ["stalls", "read timed out"],
  ["kill returns false", "read timed out"],
  ["kill throws late", "read timed out"],
  ["too late to launch", "read timed out"],
  ["finishes", "advisory Git process cost unavailable"],
  ["cannot run here", "advisory Git process cost unavailable"],
  ["malformed registry", null],
  ["throws", "read unavailable"],
  ["finishes across a wall-clock step", null],
  ["finishes across a backward wall-clock step", null],
  ["expires between registry read chunks", "read timed out"],
] as const) {
  test(`a claim keeps its lease when its advisory ${mode}`, async () => {
    await advisoryProject(
      ".worktrees/briefs/overlap.md",
      async ({ good }, repo, root) => {
        const plan = { title: "Deadline", expectedFiles: ["tracked"] };
        const holder =
          reason === null
            ? String((await good("issue.create", plan)).id)
            : undefined;
        if (holder !== undefined)
          await good("issue.claim", { id: holder }, "holder");
        if (mode === "malformed registry") {
          const undeclared = await good("issue.create", {
            title: "Undeclared",
          });
          await good("issue.claim", { id: undeclared.id }, "undeclared");
          writeFileSync(join(repo, ".git", "forge-lanes.json"), "{");
        }
        const id = String((await good("issue.create", plan)).id);
        if (mode === "expires between registry read chunks")
          writeFileSync(join(repo, ".git", "forge-lanes.json"), "[]");
        const report = join(root, "response.json");
        const reply = laneCli(
          root,
          repo,
          ["issue", "claim", id],
          "reader",
          {
            FORGE_DEVICE_ID: "lane-fixture",
          },
          ["--import", claimPreload(mode, report)],
        );
        expect(reply).toMatchObject({ exit: 0, ok: true, result: { id } });
        const { generation, expiresAt } = reply.result;
        expect(await good("issue.show", { id })).toMatchObject({
          id,
          lease: { generation, expiresAt },
        });
        const warnings = (
          reply as typeof reply & Pick<ResultEnvelope, "warnings">
        ).warnings;
        const advisory = warnings.filter(({ code }) =>
          code.startsWith("WORK_FILE"),
        );
        if (holder !== undefined) {
          const expected =
            mode === "malformed registry"
              ? ["WORK_FILE_MAP_INCOMPLETE", "WORK_FILE_OVERLAP"]
              : ["WORK_FILE_OVERLAP"];
          expect(advisory.map(({ code }) => code)).toEqual(expected);
          expect(advisory.at(-1)?.message).toContain(holder);
          if (mode === "malformed registry") {
            expect(advisory[0]?.message).toContain("undeclared");
            expect(advisory[0]?.message).toContain("lane registry unavailable");
          }
        } else {
          expect(advisory).toEqual([
            {
              code: "WORK_FILE_MAP_INCOMPLETE",
              message: `File overlap map incomplete (${reason}). Some overlap may be missing.`,
            },
          ]);
        }
        const supervision = warnings.filter(
          ({ code }) => code === "PROCESS_SUPERVISION",
        );
        if (mode === "kill returns false" || mode === "kill throws late") {
          const completion = JSON.parse(
            readFileSync(report + ".exit", "utf8"),
          ) as {
            elapsed: number;
            missedCutoff: boolean;
            pipesClosed: boolean;
            released: boolean;
            reaped: boolean;
          };
          expect({
            cutoff: completion.elapsed <= 5000 && !completion.missedCutoff,
            pipesClosed: completion.pipesClosed,
            released: completion.released,
            reaped: completion.reaped,
            warnings: supervision.length,
            evidence:
              supervision[0]?.message.includes("2147483647") &&
              supervision[0]?.message.includes("stop unconfirmed"),
            bounded: (supervision[0]?.message.length ?? Infinity) <= 2000,
          }).toEqual({
            cutoff: true,
            pipesClosed: true,
            released: true,
            reaped: false,
            warnings: 1,
            evidence: true,
            bounded: true,
          });
        }
        if (mode === "malformed registry")
          expect(supervision).toEqual([
            {
              code: "PROCESS_SUPERVISION",
              message: "Claim advisory process stop unconfirmed (PID 1234).",
            },
          ]);
        if (mode === "stalls") {
          expect(supervision).toEqual([]);
          const response = JSON.parse(readFileSync(report, "utf8")) as {
            remaining: number;
            elapsed: number;
          };
          expect(response).toMatchObject({
            started: true,
            stopped: true,
          });
          expect(response.remaining).toBeLessThanOrEqual(1000);
          expect(response.elapsed).toBeLessThanOrEqual(5000);
          expect(readFileSync(report + ".reaped", "utf8")).toBe("SIGKILL");
          const completion = JSON.parse(
            readFileSync(report + ".exit", "utf8"),
          ) as {
            elapsed: number;
          };
          expect(completion.elapsed).toBeLessThanOrEqual(5000);
          expect(completion).toMatchObject({ reaped: true, cleanupSleeps: 0 });
        }
        if (mode === "too late to launch") {
          expect(JSON.parse(readFileSync(report, "utf8"))).toMatchObject({
            started: false,
          });
        }
        if (
          mode === "finishes across a wall-clock step" ||
          mode === "finishes across a backward wall-clock step"
        ) {
          expect(JSON.parse(readFileSync(report, "utf8"))).toMatchObject({
            stepped: true,
          });
        }
        if (mode === "expires between registry read chunks") {
          expect(JSON.parse(readFileSync(report, "utf8"))).toMatchObject({
            chunks: 1,
          });
        }
      },
    );
  }, 30_000);
}
