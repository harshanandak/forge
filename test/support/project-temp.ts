import { tmpdir } from "node:os";

const ciWindowsOsDiskFlushCostTemp = "RUNNER_TEMP";

export function projectTemp(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return (
    (platform === "win32" ? env[ciWindowsOsDiskFlushCostTemp] : undefined) ||
    tmpdir()
  );
}
