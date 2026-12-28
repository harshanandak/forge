import { spawnSync } from "node:child_process";
import {
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface ChildStdoutOptions {
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly input?: string | undefined;
  readonly timeout?: number | undefined;
}

export interface ChildStdoutResult {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly pid: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly error: Error | undefined;
}

export function childStdoutSync(
  command: string,
  args: readonly string[],
  options: ChildStdoutOptions = {},
): ChildStdoutResult {
  const dir = mkdtempSync(join(tmpdir(), "forge-child-stdout-"));
  const stdoutPath = join(dir, "stdout.txt");
  const fd = openSync(stdoutPath, "w");
  let result: ReturnType<typeof spawnSync>;
  try {
    result = spawnSync(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      input: options.input,
      stdio: ["pipe", fd, "pipe"],
      encoding: "utf8",
      windowsHide: true,
      timeout: options.timeout ?? 20000,
    });
  } finally {
    closeSync(fd);
  }
  try {
    return {
      status: result.status,
      signal: result.signal,
      pid: result.pid,
      stdout: readFileSync(stdoutPath, "utf8"),
      stderr:
        typeof result.stderr === "string"
          ? result.stderr
          : (result.stderr?.toString("utf8") ?? ""),
      error: result.error,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
