import { spawn, type SpawnOptions } from "node:child_process";
import type { EventEmitter } from "node:events";
import type { ProcessHandoffPort } from "../../ports/process-handoff.ts";

type StartChild = (
  file: string,
  argv: readonly string[],
  options: Pick<
    SpawnOptions,
    "detached" | "stdio" | "shell" | "windowsHide"
  > & {
    cwd: string;
    env: Readonly<Record<string, string>>;
  },
) => Pick<EventEmitter, "once"> & { unref(): void };

export function createProcessHandoff(
  spawnChild: StartChild = spawn,
): ProcessHandoffPort {
  return {
    start(executable, argv, options) {
      return new Promise<void>((resolve, reject) => {
        if (options.signal?.aborted) {
          reject(new Error("Cancelled"));
          return;
        }
        const child = spawnChild(executable.path, [...argv], {
          cwd: options.cwd,
          env: { ...options.env },
          detached: true,
          stdio: "ignore",
          shell: false,
          windowsHide: true,
        });
        child.once("error", reject);
        child.once("spawn", () => {
          if ("pid" in child && typeof child.pid === "number")
            options.onStarted?.(child.pid);
          child.unref();
          resolve();
        });
      });
    },
  };
}
