export type ProcessErrorCode =
  | "INVALID_OPTIONS"
  | "UNSAFE_ARGUMENT"
  | "SPAWN_FAILED"
  | "TREE_KILL_FAILED"
  | "CONTAINMENT_UNAVAILABLE"
  | "PROCESS_LIMIT_EXCEEDED";

type TerminationEvidence = {
  readonly pid: number | undefined;
  readonly groupConfirmed: boolean;
  readonly leaderExited: boolean;
};

/** The command could not be started at all; a command that ran and failed is a ProcessResult. */
export class ProcessSpawnError extends Error {
  readonly code: ProcessErrorCode;
  readonly termination: TerminationEvidence | undefined;

  constructor(
    code: ProcessErrorCode,
    message: string,
    cause?: unknown,
    termination?: TerminationEvidence,
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "ProcessSpawnError";
    this.code = code;
    this.termination = termination;
  }
}
