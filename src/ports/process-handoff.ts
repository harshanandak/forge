import type { ResolvedExecutable, SpawnOptions } from "./process.ts";

export interface ProcessStartIdentity {
  readonly startedAt?: string;
  readonly command?: string;
}

export interface ProcessHandoffPort {
  start(
    executable: ResolvedExecutable,
    argv: readonly string[],
    options: Pick<SpawnOptions, "cwd" | "env" | "signal"> & {
      readonly onStarted?: (
        pid: number,
        identity: ProcessStartIdentity,
      ) => void;
    },
  ): Promise<void>;
}
