import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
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

export function projectFolders(prefix: string, existingDevice?: string) {
  const base = projectTemp();
  const work = mkdtempSync(join(base, prefix));
  const profile =
    existingDevice === undefined && base !== tmpdir()
      ? mkdtempSync(join(tmpdir(), prefix))
      : work;
  function cleanup() {
    rmSync(work, { recursive: true, force: true });
    if (profile !== work) rmSync(profile, { recursive: true, force: true });
  }
  return {
    work,
    profile,
    deviceRoot: existingDevice ?? join(profile, "device"),
    cleanup,
  };
}
