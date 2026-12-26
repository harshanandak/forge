import { existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function projectTemp(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    const fast = env.RUNNER_TEMP?.trim();
    if (fast && existsSync(fast)) {
      const directory = join(fast, "forge-project-temp");
      mkdirSync(directory, { recursive: true });
      return directory;
    }
  }
  return tmpdir();
}
