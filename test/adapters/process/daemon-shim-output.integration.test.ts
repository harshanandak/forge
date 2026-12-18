import { expect, setDefaultTimeout, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  watch,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { LocalState } from "../../../src/assembly/state.ts";
import { powerShellArgs } from "../../powershell.ts";
import { installNpmEntryShims } from "./npm-entry-shims.ts";

setDefaultTimeout(60_000);

const CLI_ARGS = ["catalog", "list", "--json"] as const;

function msysPath(input: string): string {
  return input
    .replace(/\\/g, "/")
    .replace(
      /^([A-Za-z]):\//,
      (_, letter: string) => `/${letter.toLowerCase()}/`,
    );
}

function shellQuote(input: string): string {
  return `'${input.replaceAll("'", `'\\''`)}'`;
}

function powerQuote(input: string): string {
  return `'${input.replaceAll("'", "''")}'`;
}

interface Driver {
  readonly command: string;
  readonly args: readonly string[];
}

function driverFor(
  shell: "sh" | "cmd" | "ps1",
  entry: string,
  root: string,
): Driver {
  if (shell === "cmd") {
    const file = join(root, "run.cmd");
    writeFileSync(file, `@echo off\r\n"${entry}" ${CLI_ARGS.join(" ")}\r\n`);
    return { command: "cmd.exe", args: ["/d", "/s", "/c", file] };
  }
  if (shell === "sh") {
    const file = join(root, "run.sh");
    writeFileSync(
      file,
      `${shellQuote(msysPath(entry))} ${CLI_ARGS.map(shellQuote).join(" ")}\n`,
    );
    return { command: "bash", args: [msysPath(file)] };
  }
  const command = `& ${powerQuote(entry)} ${CLI_ARGS.map(powerQuote).join(" ")}; exit $LASTEXITCODE`;
  return { command: "powershell.exe", args: powerShellArgs(command) };
}

function timestamped(
  child: ChildProcess,
  event: "exit" | "close",
): Promise<number> {
  return new Promise((resolve) => {
    child.once(event, () => resolve(performance.now()));
  });
}

function alive(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

async function stopDaemon(pid: number): Promise<void> {
  process.kill(pid);
  while (alive(pid)) await new Promise((wake) => setTimeout(wake, 20));
}

interface OutputRun {
  readonly expired: boolean;
  readonly deltaMs: number;
  readonly child: ChildProcess;
}

async function runCaptured(
  driver: Driver,
  env: NodeJS.ProcessEnv,
): Promise<OutputRun> {
  const child = spawn(driver.command, [...driver.args], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  child.stdout?.resume();
  child.stderr?.resume();
  const exitAt = timestamped(child, "exit");
  const closeAt = timestamped(child, "close");
  const failed = new Promise<never>((_resolve, reject) =>
    child.once("error", reject),
  );
  failed.catch(() => undefined);
  const exited = await Promise.race([exitAt, failed]);
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<"open">((resolvePromise) => {
    timer = setTimeout(() => resolvePromise("open"), 2_000);
  });
  const outcome = await Promise.race([
    closeAt.then((at) => ({ state: "closed" as const, at })),
    expired.then((state) => ({ state, at: Number.NaN })),
  ]);
  if (timer) clearTimeout(timer);
  return {
    expired: outcome.state === "open",
    deltaMs:
      outcome.state === "closed"
        ? Math.max(0, outcome.at - exited)
        : Number.POSITIVE_INFINITY,
    child,
  };
}

function recordedPid(path: string): number | undefined {
  if (!existsSync(path)) return undefined;
  const line = /^(\d+)\n/.exec(readFileSync(path, "utf8"));
  return line ? Number.parseInt(line[1]!, 10) : undefined;
}

async function pidRecorded(
  path: string,
  timeoutMs: number,
): Promise<number | undefined> {
  const ready = recordedPid(path);
  if (ready !== undefined) return ready;
  return await new Promise((resolvePromise) => {
    let settled = false;
    const finish = (result: number | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      watcher.close();
      resolvePromise(result);
    };
    const check = () => {
      const pid = recordedPid(path);
      if (pid !== undefined) finish(pid);
    };
    const watcher = watch(dirname(path), check);
    watcher.on("error", () => finish(undefined));
    const timer = setTimeout(() => finish(recordedPid(path)), timeoutMs);
    timer.unref();
    check();
  });
}

test.skipIf(process.platform !== "win32").each([
  ["powershell.exe", "ps1"],
  ["cmd.exe", "cmd"],
  ["bash", "sh"],
] as const)(
  "a cold daemon launched through the npm %s entry releases captured output within two seconds",
  async (_name, shell) => {
    const root = mkdtempSync(join(tmpdir(), "forge-daemon-shim-"));
    const device = join(root, "d");
    const deviceState = LocalState.deviceRecords(device);
    await deviceState.open(true);
    await deviceState.close();
    const probeLog = join(root, "daemon-pids.log");
    const recorder =
      'import{appendFileSync}from"node:fs";if(/[\\\\/]forge-daemon\\.[cm]?js$/.test(process.argv[1]??""))appendFileSync(process.env.FORGE_DAEMON_PROBE_LOG??"",String(process.pid)+"\\n");';
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      FORGE_DEVICE_ROOT: device,
      FORGE_DAEMON_PROBE_LOG: probeLog,
      NODE_OPTIONS: `--import data:text/javascript,${encodeURIComponent(recorder)}`,
    };
    delete env.FORGE_DAEMON;
    let failure: Error | undefined;
    try {
      const packageRoot = resolve(import.meta.dirname, "..", "..", "..");
      const shims = installNpmEntryShims(root, packageRoot);
      const entry =
        shell === "ps1" ? shims.ps1 : shell === "cmd" ? shims.cmd : shims.sh;
      const started = performance.now();
      const run = await runCaptured(driverFor(shell, entry, root), env);
      const exitedAt = performance.now() - started;
      const pid = await pidRecorded(probeLog, 5_000);
      const probe = `exited after ${Math.round(exitedAt)} ms, probe ${JSON.stringify(existsSync(probeLog) ? readFileSync(probeLog, "utf8") : null)} after ${Math.round(performance.now() - started)} ms`;
      const sawDaemon = pid !== undefined;
      const daemonRunning = sawDaemon && alive(pid);
      if (daemonRunning) await stopDaemon(pid);
      if (run.expired) {
        run.child.stdout?.destroy();
        run.child.stderr?.destroy();
      }
      expect(sawDaemon, probe).toBe(true);
      expect(daemonRunning, probe).toBe(true);
      expect(run.expired).toBe(false);
      if (!run.expired) expect(run.deltaMs).toBeLessThan(2_000);
    } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error));
    }
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    } catch (error) {
      failure ??= error instanceof Error ? error : new Error(String(error));
    }
    if (failure !== undefined) throw failure;
  },
);
