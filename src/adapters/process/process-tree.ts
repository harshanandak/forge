import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import type { ProcessResult, SpawnOptions } from "../../ports/process.ts";
import { captureStreams, type StreamCapture } from "./capture.ts";
import { ProcessSpawnError } from "./errors.ts";
import type { SpawnPlan } from "./plan.ts";
import { linuxTunnelLauncher } from "./report-sender-launch.ts";
import { cleanupRemaining, type SupervisionOptions } from "./supervision.ts";
import { runBunProcessTree } from "./bun-process-tree.ts";

const useBun =
  process.platform !== "win32" && process.versions.bun !== undefined;

type Kill = (pid: number, signal: NodeJS.Signals | 0) => boolean | void;
type KillState = "present" | "gone" | "refused" | "failed";

/** The time source the stop sequence paces itself by; tests pass one they advance themselves. */
export interface StopClock {
  now(): number;
  sleep(ms: number): Promise<unknown>;
}

const realClock: StopClock = { now: () => performance.now(), sleep };

/** Extra group SIGKILLs after the first, to catch a child forked while the first one landed. */
const SIGKILL_RESENDS = 3;
const SIGKILL_RESEND_INTERVAL_MS = 25;

/**
 * Ends the POSIX process group led by `pid`: SIGTERM the group, then SIGKILL whatever is left
 * after half the cleanup budget, re-sent a few times so a child forked mid-kill is caught. SIGKILL cannot be caught or ignored, so once the OS accepts
 * it for the group every member is dead; members still answering a signal-zero probe after that
 * are zombies waiting to be reaped and are not polled for. Resolves false only when a signal
 * could not be delivered for a reason other than the group being gone.
 *
 * macOS skips zombies when signalling a group and answers EPERM when no live member is left,
 * so a group whose members all died but are not yet reaped looks refused. A refusal is therefore
 * re-checked after `reaped` (the leader's exit) settles: once the leader is reaped the group
 * disappears (ESRCH) unless a live member really refuses the signal.
 */
export async function endProcessGroup(
  pid: number,
  timing: Pick<
    SupervisionOptions,
    "cleanupTimeoutMs" | "pollIntervalMs" | "cleanupDeadline"
  >,
  kill: Kill = (target, signal) => process.kill(target, signal),
  reaped: Promise<unknown> = Promise.resolve(),
  clock: StopClock = realClock,
  immediateKill?: () => KillState | undefined,
): Promise<boolean> {
  const now = clock.now();
  const deadline = Math.min(
    now + timing.cleanupTimeoutMs,
    timing.cleanupDeadline ?? Infinity,
  );
  const grace = now + (deadline - now) / 2;
  let state = immediateKill?.() ?? signalGroup(kill, pid, "SIGTERM");
  while (state === "present" && !immediateKill?.() && clock.now() < grace) {
    await clock.sleep(Math.min(timing.pollIntervalMs, grace - clock.now()));
    state = signalGroup(kill, pid, 0);
  }
  if (state === "gone") return true;
  const immediate = immediateKill?.();
  if (immediate === "refused") {
    await within(reaped, deadline - clock.now());
    return signalGroup(kill, pid, 0) === "gone";
  }
  state = immediate ?? signalGroup(kill, pid, "SIGKILL");
  const groupGone = () =>
    immediateKill?.() === "present" && signalGroup(kill, pid, 0) === "gone";
  // A member forking while the first SIGKILL lands can publish a child that misses it, so the
  // group is sent SIGKILL again a few times; ESRCH means it is gone. These are safety repeats,
  // not policy, and they stay inside the cleanup budget.
  let resends = 0;
  while (
    state === "refused" ||
    (state === "present" && resends < SIGKILL_RESENDS)
  ) {
    if (groupGone()) return true;
    const left = deadline - clock.now();
    if (left <= 0) break;
    if (state === "refused") {
      await within(reaped, left);
      if (groupGone()) return true;
      const wait = Math.min(timing.pollIntervalMs, deadline - clock.now());
      if (wait <= 0) break;
      await clock.sleep(wait);
    } else {
      resends++;
      await clock.sleep(Math.min(SIGKILL_RESEND_INTERVAL_MS, left));
    }
    state = signalGroup(kill, pid, "SIGKILL");
  }
  return state === "present" || state === "gone";
}

const LEFT_BEHIND_GRACE_MS = 500;

export async function lingers(
  alive: () => boolean,
  timing: SupervisionOptions,
): Promise<boolean> {
  const grace = cleanupRemaining(timing, 2 * LEFT_BEHIND_GRACE_MS) / 2;
  const until = performance.now() + grace;
  while (alive()) {
    if (performance.now() >= until) return true;
    await sleep(10);
  }
  return false;
}

export function groupLingers(
  pid: number,
  timing: SupervisionOptions,
): Promise<boolean> {
  return lingers(
    () =>
      signalGroup((target, kind) => process.kill(target, kind), pid, 0) ===
      "present",
    timing,
  );
}

/** Only ESRCH proves the group is gone; EPERM is a refusal, any other error a failure. */
function signalGroup(
  kill: Kill,
  pid: number,
  signal: NodeJS.Signals | 0,
): KillState {
  try {
    return kill(-pid, signal) === false ? "failed" : "present";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
    return code === "ESRCH" ? "gone" : code === "EPERM" ? "refused" : "failed";
  }
}

export const immediateProcessAbort: unique symbol = Symbol(
  "immediate process abort",
);

const liveGroups = new Set<() => void>();

function reapGroups() {
  for (const stop of liveGroups) stop();
}

function onInterrupt() {
  terminate("SIGINT", onInterrupt);
}

function onTerminate() {
  terminate("SIGTERM", onTerminate);
}

function terminate(signal: "SIGINT" | "SIGTERM", listener: () => void) {
  const hostDecidesWhenToExit = process.listenerCount(signal) > 1;
  if (hostDecidesWhenToExit) return;
  reapGroups();
  process.off(signal, listener);
  process.kill(process.pid, signal);
}

export function trackGroup(stop: () => void): () => void {
  if (!liveGroups.size) {
    process.on("exit", reapGroups);
    process.prependListener("SIGINT", onInterrupt);
    process.prependListener("SIGTERM", onTerminate);
  }
  liveGroups.add(stop);
  return () => {
    liveGroups.delete(stop);
    if (liveGroups.size) return;
    process.off("exit", reapGroups);
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
  };
}

export function watchGroupAbort(
  pid: number | undefined,
  signal: AbortSignal | undefined,
): { state: () => KillState | undefined; dispose(): void } {
  let state: KillState | undefined;
  const kill = () => {
    if (pid === undefined) return;
    const result = signalGroup(
      (target, kind) => process.kill(target, kind),
      pid,
      "SIGKILL",
    );
    state = result;
  };
  const release = pid === undefined ? undefined : trackGroup(kill);
  const stop = () => {
    if (signal?.reason === immediateProcessAbort) kill();
  };
  signal?.addEventListener("abort", stop, { once: true });
  if (signal?.aborted) stop();
  return {
    state: () => state,
    dispose() {
      release?.();
      signal?.removeEventListener("abort", stop);
    },
  };
}

export async function within(
  pending: Promise<unknown>,
  ms: number,
): Promise<void> {
  if (ms <= 0) return;
  let wait: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    pending,
    new Promise<void>((resolve) => (wait = setTimeout(resolve, ms))),
  ]);
  clearTimeout(wait);
}

/**
 * Runs the command directly, without a helper process, on POSIX only. It leads its own process
 * group (`detached`), so the whole group is ended on timeout, cancellation and normal exit alike.
 * Windows keeps the helper and its Job Object: taskkill /T cannot reach a detached descendant
 * whose parent already exited.
 */
export function runProcessTree(
  plan: SpawnPlan,
  options: SpawnOptions,
  supervision: SupervisionOptions,
  started: number,
): Promise<ProcessResult> {
  if (
    (options.toolServer || (options.tunnel && !useBun)) &&
    process.platform === "linux"
  ) {
    const launcher = linuxTunnelLauncher();
    plan = {
      ...plan,
      file: process.execPath,
      args: [
        ...(useBun ? ["--no-env-file"] : []),
        launcher,
        String(process.pid),
        plan.file,
        ...plan.args,
      ],
    };
  }
  if (useBun) return runBunProcessTree(plan, options, supervision, started);
  return new Promise((resolveRun, rejectRun) => {
    const spawned = performance.now();
    const now = () => performance.now() - spawned;
    const timeline: Record<string, number | string | null> = {};
    const bytes = { stdout: 0, stderr: 0 };
    let diagnostics: ProcessResult["diagnostics"];
    const child = spawn(plan.file, [...plan.args], {
      cwd: options.cwd,
      env: { ...options.env },
      stdio: [
        options.stdin === undefined && !options.converse ? "ignore" : "pipe",
        "pipe",
        "pipe",
      ],
      detached: true,
      shell: false,
    });
    const groupAbort = watchGroupAbort(child.pid, options.signal);
    const { stdout, stderr } = captureStreams(options);
    let failure: Error | undefined;
    const capture = (stream: StreamCapture, chunk: Buffer): void => {
      const name = stream === stdout ? "stdout" : "stderr";
      if (chunk.length) timeline[`${name}FirstData`] ??= now();
      bytes[name] += chunk.length;
      try {
        stream.push(chunk);
      } catch (error) {
        failure ??=
          error instanceof Error ? error : new Error("Output capture failed");
        void settle(true);
      }
    };
    child.stdout?.on("data", (chunk: Buffer) => capture(stdout, chunk));
    child.stderr?.on("data", (chunk: Buffer) => capture(stderr, chunk));
    child.once("spawn", () => (timeline.spawn = now()));
    for (const name of ["stdout", "stderr"] as const)
      child[name]?.once("end", () => (timeline[`${name}End`] = now()));
    if (options.stdin !== undefined) {
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(options.stdin);
    }
    const exited = new Promise<void>((resolve) =>
      child.once("exit", (code, signal) => {
        Object.assign(timeline, {
          exit: now(),
          exitCode: code,
          exitSignal: signal,
        });
        resolve();
      }),
    );
    const closed = new Promise<void>((resolve) =>
      child.once("close", () => {
        timeline.close = now();
        resolve();
      }),
    );
    let pipesClosed = false;
    void closed.then(() => (pipesClosed = true));
    let timedOut = false,
      interrupted = false,
      settling = false;
    const settle = async (interrupt: boolean): Promise<void> => {
      if (settling) return;
      settling = true;
      interrupted = interrupt;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", cancel);
      const pid = child.pid;
      const leftBehind =
        options.converse &&
        !interrupt &&
        pid !== undefined &&
        (await groupLingers(pid, supervision));
      const confirmed =
        pid === undefined ||
        (await endProcessGroup(
          pid,
          supervision,
          undefined,
          exited,
          undefined,
          groupAbort.state,
        ));
      groupAbort.dispose();
      if (pid !== undefined) {
        if (child.exitCode === null && child.signalCode === null)
          await within(
            exited,
            cleanupRemaining(supervision, supervision.cleanupTimeoutMs),
          );
        if (!pipesClosed)
          await within(
            closed,
            cleanupRemaining(supervision, supervision.drainTimeoutMs),
          );
      }
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      const leaderExited = child.exitCode !== null || child.signalCode !== null;
      if (!confirmed || (pid !== undefined && !leaderExited)) {
        child.unref();
        failure = new ProcessSpawnError(
          "TREE_KILL_FAILED",
          "The process tree could not be confirmed stopped",
          failure,
          { pid, groupConfirmed: confirmed, leaderExited },
        );
      }
      if (failure !== undefined) return rejectRun(failure);
      resolveRun({
        exitCode: interrupted ? null : child.exitCode,
        signal: interrupted ? "SIGKILL" : child.signalCode,
        stdout: stdout.text(),
        stderr: stderr.text(),
        timedOut,
        truncated: !pipesClosed || stdout.truncated || stderr.truncated,
        durationMs: Math.round(performance.now() - started),
        ...(diagnostics === undefined ? {} : { diagnostics }),
        supervision: {
          mode: "supervised",
          backend: "process-group",
          supervisorPid: pid ?? 0,
          ...(pid === undefined ? {} : { commandPid: pid }),
          stoppedPids: pid === undefined ? [] : [pid],
          ...(pid === undefined ? {} : { groupId: pid }),
          confirmed: true,
          ...(options.converse ? { leftBehind: leftBehind === true } : {}),
          pidSnapshotComplete: false,
          supervisorResidentBytes: 0,
        },
        ...(options.capture
          ? {
              outputEvidence: {
                stdout: stdout.evidence(pipesClosed),
                stderr: stderr.evidence(pipesClosed),
              },
            }
          : {}),
      });
    };
    const cancel = (): void => void settle(true);
    const timer = setTimeout(
      () => {
        timedOut = true;
        diagnostics = {
          exitCode: child.exitCode,
          signalCode: child.signalCode,
          killed: child.killed,
          stdoutReadableEnded: child.stdout?.readableEnded,
          stderrReadableEnded: child.stderr?.readableEnded,
          stdoutBytes: bytes.stdout,
          stderrBytes: bytes.stderr,
          timeline: { ...timeline },
        };
        cancel();
      },
      Math.max(1, options.timeoutMs - (performance.now() - started)),
    );
    options.signal?.addEventListener("abort", cancel, { once: true });
    if (options.signal?.aborted) cancel();
    child.once("error", (cause) => {
      failure ??= new ProcessSpawnError(
        "SPAWN_FAILED",
        "Could not start command",
        cause,
      );
      void settle(false);
    });
    void exited.then(() => settle(false));
    if (options.converse && child.stdin) {
      const { stdin } = child;
      stdin.on("error", () => undefined);
      try {
        options.converse({
          write(text, done) {
            if (!stdin.writable) throw new Error("Input closed");
            stdin.write(text, done);
          },
          end: () => void stdin.end(),
        });
      } catch (error) {
        failure ??=
          error instanceof Error ? error : new Error("The conversation failed");
        void settle(true);
      }
    }
  });
}
