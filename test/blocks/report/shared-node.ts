import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  type Dirent,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { REPORT_SENDER_DEADLINE_MS } from "../../../src/assembly/report-sender.ts";
import { powerShellArgs } from "../../powershell.ts";
import {
  type AttributionRunner,
  cleanupAttribution,
} from "../../tools/cleanup-attribution.ts";
import { executablesUnder } from "../../tools/fixture-executables.ts";
import { removeFixtureRoot } from "./fixture-cleanup.ts";

const PROCESS_QUERY_LIMIT_MS = 20_000;

const WAIT_FOR_SHARED_NODE = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
$exe = $env:FORGE_SHARED_NODE
$name = [IO.Path]::GetFileName($exe)
$limit = [int]$env:FORGE_SHARED_NODE_WAIT_MS
$clock = [Diagnostics.Stopwatch]::StartNew()
for (;;) {
  $all = @(Get-CimInstance Win32_Process)
  if (-not ($all | Where-Object { $_.ProcessId -eq $PID })) { throw 'incomplete process list' }
  $left = @($all | Where-Object { $_.ExecutablePath -eq $exe -or (-not $_.ExecutablePath -and $_.Name -eq $name) })
  $remaining = $limit - $clock.ElapsedMilliseconds
  if ($left.Count -eq 0 -or $remaining -le 0) { break }
  $process = Get-Process -Id $left[0].ProcessId -ErrorAction SilentlyContinue
  if ($process) { [void]$process.WaitForExit([int]$remaining) }
}
$running = @($left | ForEach-Object { [pscustomobject]@{ pid = [int]$_.ProcessId; command = [string]$_.CommandLine } })
ConvertTo-Json -Compress -Depth 3 -InputObject @{ running = $running }
`;

let folder: string | undefined;
let node: string | undefined;

export function sharedNode(source: string): string {
  if (node) return node;
  folder ??= realpathSync.native(
    mkdtempSync(join(tmpdir(), "forge-report-node-")),
  );
  const runtime = join(folder, "runtime Ω node");
  mkdirSync(runtime, { recursive: true });
  const copy = join(runtime, basename(source));
  copyFileSync(source, copy);
  node = copy;
  return copy;
}

export function removeSharedNode(): void {
  if (!folder) return;
  const target = folder;
  folder = undefined;
  node = undefined;
  cleanupAttribution(target, () =>
    rmSync(target, { recursive: true, force: true }),
  );
}

function withoutFolders(command: string): string {
  return command.replace(/"[^"]*"|[^\s"]+/gu, (part) =>
    part.replace(
      /(?:file:\/\/\/)?(?:(?<![A-Za-z])[A-Za-z]:|\\)[\\/](?:.*[\\/])?/u,
      "[path]/",
    ),
  );
}

function runningFrom(text: string): { pid: number; command: string }[] {
  const reply = JSON.parse(text) as { running?: unknown } | null;
  if (!Array.isArray(reply?.running)) throw new Error("no process list");
  return reply.running.map((item: unknown) => {
    const { pid, command } = (item ?? {}) as Record<string, unknown>;
    if (typeof pid !== "number" || typeof command !== "string")
      throw new Error("incomplete process");
    return { pid, command };
  });
}

export function assertSharedNodeExited(
  run: AttributionRunner = spawnSync,
  waitMs: number = REPORT_SENDER_DEADLINE_MS,
): void {
  if (!node || !process.env.FORGE_RED_PROOF_CHECKS) return;
  const result = run("powershell.exe", powerShellArgs(WAIT_FOR_SHARED_NODE), {
    encoding: "utf8",
    timeout: PROCESS_QUERY_LIMIT_MS,
    windowsHide: true,
    env: {
      ...process.env,
      FORGE_SHARED_NODE: node,
      FORGE_SHARED_NODE_WAIT_MS: String(waitMs),
    },
  });
  let running: ReturnType<typeof runningFrom>;
  try {
    if (result.error || result.status !== 0) throw new Error("query failed");
    running = runningFrom(result.stdout);
  } catch {
    const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
    throw new Error(
      `The process list could not be read, so a process started from the shared node copy may still be running (exit ${result.status ?? "none"}, code ${code ?? "none"})`,
    );
  }
  if (running.length)
    throw new Error(
      `Processes started from the shared node copy were still running after the test: ${running.map(({ pid, command }) => `PID ${pid} (${withoutFolders(command) || "command line unavailable"})`).join(", ")}`,
    );
}

function entriesWithoutLinks(root: string): Dirent[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name);
    const info = lstatSync(path);
    return info.isDirectory() && !info.isSymbolicLink()
      ? [entry, ...entriesWithoutLinks(path)]
      : [entry];
  });
}

function assertNoExecutables(root: string): void {
  const found = executablesUnder(root, entriesWithoutLinks);
  if (found.length && process.env.FORGE_RED_PROOF_CHECKS)
    throw new Error(
      `A per-test root held an executable (a scan can hold it and fail the removal with EBUSY): ${found.join(", ")}`,
    );
}

export function removePackedRoot(root: string, run?: AttributionRunner): void {
  const failures: unknown[] = [];
  for (const step of [
    () => assertSharedNodeExited(run),
    () => assertNoExecutables(root),
    () => removeFixtureRoot(root),
  ])
    try {
      step();
    } catch (error) {
      failures.push(error);
    }
  if (failures.length === 1) throw failures[0];
  if (failures.length)
    throw new AggregateError(failures, failures.map(String).join("; "));
}
