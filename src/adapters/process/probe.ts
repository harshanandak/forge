import { spawnSync } from "node:child_process";

type Probe = { status: number | null; stdout: string; failed: boolean };

export function probeExecutable(
  executable: string,
  args: readonly string[],
  timeoutMs: number,
): Probe {
  const run = spawnSync(executable, [...args], {
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
  });
  return {
    status: run.status,
    stdout: run.stdout ?? "",
    failed: run.error !== undefined,
  };
}
