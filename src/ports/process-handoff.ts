import type { ResolvedExecutable, SpawnOptions } from "./process.ts";

export interface ProcessHandoffPort {
  start(
    executable: ResolvedExecutable,
    argv: readonly string[],
    options: Pick<SpawnOptions, "cwd" | "env" | "signal"> & {
      readonly onStarted?: (pid: number, sessionBound?: boolean) => void;
    },
  ): Promise<void>;
}
