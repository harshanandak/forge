import { isDeepStrictEqual } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  attempt,
  createPrivateRunDirectory,
  errorCode,
  inspect,
  readPrivateText,
  replaceDurable,
  removePrivateTreeNow,
  removePrivateTextIf,
  writePrivateTextAtomic,
} from "../../adapters/fs/durable-io.ts";
import {
  createProcessHandoff,
  currentJobLimits,
  processIsGone,
  processStartTime,
} from "../../adapters/process/index.ts";
import { onAbort } from "../../contract/abort.ts";
import { refuse } from "../../core/trust/index.ts";
import type { Warning } from "../../generated/types.ts";
import { buildIdentity } from "../../version.ts";
import { machineLockWaitMs } from "./home-machine.ts";

let parentWatch: ReturnType<typeof setInterval> | undefined;
const killOnCloseReady = "ready:killOnClose";
const log = "serve.log";
const launch = process.env.FORGE_SERVE_LAUNCH;
export const child: boolean = !!launch && /^run-[a-zA-Z0-9]{6}$/.test(launch);
const channel = (name = "reply") => join(tmpdir(), launch!, name);
const readHome = (dir: string, name: string) =>
  readPrivateText(
    dir,
    join(dir, name),
    65536,
    undefined,
    undefined,
    false,
    false,
    "allow-setgid-sticky",
  );
const read = (dir: string, name: string) =>
  attempt(() => readPrivateText(dir, join(dir, name), 65536));
const retry = (noun: string) => `Run forge ${noun} status and retry.`;
export function startupFailure(message: string): void {
  if (child) attempt(() => writePrivateTextAtomic(channel(), message));
}

export async function serveUntilStopped(
  dir: string,
  address: string,
  projects: string[],
  ready: string | undefined,
  wait: (signal: AbortSignal) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  const started = processStartTime(process.pid);
  if (!started)
    refuse(
      "UNAVAILABLE",
      "Cannot verify process identity. Check process permissions and retry.",
    );
  const id = randomUUID();
  const record = JSON.stringify({
    pid: process.pid,
    started,
    id,
    address,
    projects,
    since: new Date().toISOString(),
    build: buildIdentity,
    message: ready?.trim() ?? "Forge ready at " + address,
  });
  if (Buffer.byteLength(record) > 65536)
    refuse(
      "UNAVAILABLE",
      "Too many projects for serve.log. Use a smaller home.",
    );
  writePrivateTextAtomic(join(dir, log), record);
  process.once("exit", () => {
    attempt(() => removePrivateTextIf(join(dir, log), record));
    attempt(() => removePrivateTextIf(join(dir, "serve.stop"), id));
  });
  const controller = new AbortController();
  const timer = setInterval(() => {
    if (attempt(() => readHome(dir, "serve.stop")) === id) controller.abort();
  }, 250);
  try {
    if (child) {
      const killOnClose =
        process.platform === "win32" &&
        attempt(currentJobLimits)?.killOnClose !== false;
      writePrivateTextAtomic(
        channel(),
        killOnClose ? killOnCloseReady : "ready",
      );
      for (
        let i = 0;
        read(join(tmpdir(), launch!), "accepted") !== "accepted";
        i++
      ) {
        if (
          i === 100 ||
          signal?.aborted ||
          !attempt(() => inspect(join(tmpdir(), launch!)))
        )
          return;
        await delay(50);
      }
      replaceDurable(channel("accepted"), channel("confirmed"));
      clearInterval(parentWatch);
    }
    await wait(
      signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    );
  } finally {
    clearInterval(timer);
  }
}

function runningRecord(dir: string, foreground = false) {
  let raw: string;
  try {
    raw = readHome(dir, log);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    refuse(
      "UNAVAILABLE",
      "Cannot read serve.log. Check Home and file permissions.",
    );
  }
  const info = attempt((): unknown => JSON.parse(raw)) as
    | {
        pid: number;
        started: string;
        id: string;
        address: string;
        projects: string[];
        since: string;
        build: typeof buildIdentity;
      }
    | undefined;
  if (
    !info ||
    !Number.isSafeInteger(info.pid) ||
    info.pid < 1 ||
    typeof info.started !== "string" ||
    typeof info.id !== "string"
  ) {
    if (foreground) return;
    refuse("UNAVAILABLE", "Invalid serve.log. Check the Home record.");
  }
  return info;
}

export function homeRunning(dir: string, foreground: boolean): boolean {
  return current(dir, false, "serve", foreground) !== undefined;
}

function current(
  dir: string,
  stop = false,
  noun = "serve",
  foreground = false,
) {
  const info = runningRecord(dir, foreground);
  if (!info) return;
  const actual = processStartTime(info.pid);
  if (actual === info.started) return info;
  if (stop && (actual || !processIsGone(info.pid, info.started)))
    refuse(
      "UNAVAILABLE",
      `Server identity changed. Check forge ${noun} status before retrying.`,
    );
}

export async function control(
  dir: string,
  stop: boolean,
  noun = "serve",
): Promise<object> {
  const info = current(dir, stop, noun);
  if (!info) return { running: false, message: "Home is not running." };
  const { pid, started, id, address, projects, since, build } = info;
  if (!stop) return { running: true, address, projects, since, build };
  writePrivateTextAtomic(join(dir, "serve.stop"), id);
  for (let i = 0; i < 300; i++) {
    if (processIsGone(pid, started))
      return { running: false, message: "Home stopped." };
    await delay(100);
  }
  refuse("UNAVAILABLE", "Still waiting for shutdown. " + retry(noun));
}

const safe = (line: string) =>
  line.replace(
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
    (ch) => "\\u{" + ch.codePointAt(0)!.toString(16) + "}",
  );
function valid(lines: unknown): lines is string[] {
  return (
    Array.isArray(lines) &&
    lines.length <= 12 &&
    lines.every(
      (line) => typeof line === "string" && Buffer.byteLength(line) <= 4096,
    )
  );
}
export function approvalRequest(): string {
  const request = read(join(tmpdir(), launch!), "request");
  if (!request) refuse("HOME_START_REFUSED", "Missing approval request.");
  return request;
}

export function approvalChannel(stop: AbortController): {
  check: () => Promise<void>;
  progress: (line: string) => void;
  pending: (seconds: number) => void;
  finish: (failure?: string) => void;
} {
  const folder = join(tmpdir(), launch!);
  let parent: string | undefined;
  let errors = 0;
  const check = (tick = false) => {
    const value = read(folder, "parent");
    parent ??= value;
    const pid = Number(parent?.split(":")[0]);
    const expected = parent?.slice(parent.indexOf(":") + 1);
    const actual = parent && processStartTime(pid);
    if (
      (value === undefined
        ? attempt(() => !!inspect(channel("parent"))) !== false
        : value === parent && !actual && !processIsGone(pid, expected)) &&
      (!tick || ++errors <= 2)
    )
      return false;
    errors = 0;
    if (!parent || value !== parent || actual !== expected) {
      clearInterval(parentWatch);
      stop.abort();
      if (parent) attempt(() => removePrivateTreeNow(folder));
    }
    return true;
  };
  parentWatch = setInterval(() => check(true), 250);
  check();
  const lines: string[] = [];
  let seconds = 0;
  function publish(approved = false, failure?: string) {
    check();
    stop.signal.throwIfAborted();
    const prompt = approved || failure ? "final-prompt" : "prompt";
    const output = JSON.stringify(lines);
    const text = JSON.stringify({
      kind: "approval",
      prompt,
      seconds,
      approved,
      failure,
    });
    if (
      !valid(lines) ||
      Buffer.byteLength(output) + Buffer.byteLength(text) > 65536
    )
      refuse("HOME_START_REFUSED", "Approval output too large.");
    writePrivateTextAtomic(join(folder, prompt), output);
    writePrivateTextAtomic(
      join(folder, approved || failure ? "decision" : "approval"),
      text,
    );
  }
  return {
    async check() {
      while (!stop.signal.aborted && !check()) await delay(250);
      stop.signal.throwIfAborted();
    },
    progress(line) {
      if (!valid([...lines, line]))
        refuse("HOME_START_REFUSED", "Approval output too large.");
      lines.push(line);
    },
    pending(value) {
      seconds = value;
      publish();
    },
    finish(failure) {
      if (failure || stop.signal.aborted) clearInterval(parentWatch);
      if (!stop.signal.aborted) publish(!failure, failure);
    },
  };
}

function approvalReader(folder: string) {
  let printed = 0,
    pending = false,
    approved = false;
  let deadline = performance.now() + 45000;
  return () => {
    const text = read(folder, "decision") ?? read(folder, "approval");
    if (text) {
      const data = attempt((): unknown => JSON.parse(text)) as
        | {
            kind: string;
            prompt: string;
            seconds: number;
            approved: boolean;
            failure?: string;
          }
        | undefined;
      const lines = attempt((): unknown =>
        JSON.parse(
          read(
            folder,
            data?.prompt === "final-prompt" ? "final-prompt" : "prompt",
          ) ?? "",
        ),
      );
      if (
        data?.kind !== "approval" ||
        !(data.prompt === "prompt" || data.prompt === "final-prompt") ||
        !valid(lines) ||
        !Number.isSafeInteger(data.seconds) ||
        data.seconds < 0 ||
        typeof data.approved !== "boolean" ||
        (data.failure !== undefined &&
          (typeof data.failure !== "string" || data.failure.length > 4096))
      )
        refuse("UNAVAILABLE", "Invalid approval message.");
      for (const line of lines.slice(printed))
        process.stderr.write(safe(line) + "\n");
      printed = Math.max(printed, lines.length);
      if (data.failure) refuse("HOME_START_REFUSED", safe(data.failure));
      if (data.approved && !approved) {
        approved = true;
        deadline = performance.now() + 45000;
      } else if (data.seconds && !pending && !approved) {
        pending = true;
        deadline =
          performance.now() +
          Math.min(data.seconds, 3600) * 1000 +
          machineLockWaitMs +
          1000;
      }
    }
    return performance.now() < deadline;
  };
}

export async function background(
  dir: string,
  input: Record<string, unknown>,
  words: readonly [string, ...string[]],
  warnings: Warning[],
  signal?: AbortSignal,
): Promise<object> {
  const [noun] = words;
  if (current(dir))
    refuse(
      "UNAVAILABLE",
      `Home is already running. Run forge ${noun} stop first.`,
    );
  const folder = createPrivateRunDirectory(tmpdir());
  const accepted = join(folder, "accepted");
  const cancel = () => {
    attempt(() => replaceDurable(accepted, join(folder, "cancelled")));
    attempt(() =>
      replaceDurable(join(folder, "parent"), join(folder, "aborted")),
    );
  };
  const offAbort = signal ? onAbort(signal, cancel) : () => {};
  const approval =
    typeof input.approve === "string" ? approvalReader(folder) : undefined;
  let failed = false;
  let homeConfirmed = false;
  try {
    signal?.throwIfAborted();
    const args = { ...input };
    if (typeof args.approve === "string") {
      writePrivateTextAtomic(join(folder, "request"), args.approve);
      args.approve = "private";
    }
    if (approval)
      writePrivateTextAtomic(
        join(folder, "parent"),
        process.pid + ":" + processStartTime(process.pid),
      );
    let pid = 0;
    await createProcessHandoff().start(
      { kind: "resolved", path: process.execPath },
      [process.argv[1]!, ...words, "--input", JSON.stringify(args)],
      {
        ...(signal ? { signal } : {}),
        cwd: process.cwd(),
        env: {
          ...process.env,
          FORGE_SERVE_LAUNCH: folder.slice(-10),
        },
        onStarted: (value) => {
          pid = value;
        },
      },
    );
    const started = processStartTime(pid);
    for (let i = 0; approval || i < 450; i++) {
      signal?.throwIfAborted();
      const reply = read(folder, "reply");
      if (approval && !approval()) break;
      if (reply === "ready" || reply === killOnCloseReady) {
        signal?.throwIfAborted();
        const info = current(dir);
        if (info?.pid === pid && info.started === started) {
          const confirmed = join(folder, "confirmed");
          writePrivateTextAtomic(accepted, "accepted");
          for (let n = 0; !attempt(() => inspect(confirmed)); n++) {
            if (signal?.aborted || n === 100) {
              try {
                replaceDurable(accepted, join(folder, "cancelled"));
              } catch (error) {
                if (errorCode(error) !== "ENOENT") throw error;
                if (inspect(confirmed)) break;
              }
              refuse(
                "UNAVAILABLE",
                "Startup confirmation failed. " + retry(noun),
              );
            }
            await delay(50);
          }
          homeConfirmed = true;
          for (let n = 0; ; n++) {
            const record = attempt(() => runningRecord(dir));
            if (processIsGone(pid, info.started))
              refuse("UNAVAILABLE", "Home did not start. " + retry(noun));
            if (
              processStartTime(pid) === info.started &&
              isDeepStrictEqual(record, info)
            )
              break;
            if (n === 3)
              refuse(
                "UNAVAILABLE",
                `Home start confirmed, but its state could not be checked. Run forge ${noun} status.`,
              );
            await delay(50);
          }
          if (reply === killOnCloseReady)
            warnings.push({
              code: "UNAVAILABLE",
              message:
                "This Home may stop when this session ends. Start it from a local Windows terminal to keep it running after SSH logout.",
            });
          return {
            address: info.address,
            log,
            stop: `forge ${noun} stop --data-dir <same folder>`,
          };
        }
        break;
      }
      if (reply) refuse("UNAVAILABLE", approval ? safe(reply) : reply);
      if (started && processIsGone(pid, started)) {
        approval?.();
        break;
      }
      await delay(100);
    }
    return refuse("UNAVAILABLE", "Home did not start. " + retry(noun));
  } catch (error) {
    failed = true;
    if (signal?.aborted && !homeConfirmed)
      refuse(
        "HOME_START_REFUSED",
        approval
          ? "Approval cancelled. Run serve up --approve again."
          : "Start cancelled. " + retry(noun),
      );
    throw error;
  } finally {
    offAbort();
    try {
      removePrivateTreeNow(folder);
    } catch {
      if (!failed)
        warnings.push({
          code: "UNAVAILABLE",
          message: "Could not remove the private startup folder.",
        });
    }
  }
}
