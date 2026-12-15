import { ForgeFailure } from "../contract/failure.ts";
import type { RemoteMigrationResult } from "./remote-migrate.ts";

export function migrationLocalSwitchFailure(
  error: unknown,
  migration: RemoteMigrationResult,
  origin: string,
  project: string,
): ForgeFailure {
  return new ForgeFailure({
    code: error instanceof ForgeFailure ? error.error.code : "UNAVAILABLE",
    message: `The target is live at ${origin}/p/${project}; only the local switch failed.`,
    retry: "never",
    repair:
      "Rerun the same command to finish the local switch; the source must not be released.",
    observed: migration,
  });
}
