import { spawn } from "node:child_process";

export type CapturedProcess = {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  error: Error | null;
};

export function spawnCapture(
  command: string,
  args: readonly string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeout?: number;
    input?: string;
  },
): Promise<CapturedProcess> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      timeout: options.timeout,
      windowsHide: true,
    });
    let stdout = "",
      stderr = "",
      error: Error | null = null;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", (cause) => {
      error = cause;
      if (child.pid === undefined)
        resolve({ status: null, signal: null, stdout, stderr, error });
    });
    child.once("close", (status, signal) => {
      resolve({ status, signal, stdout, stderr, error });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(options.input);
  });
}
