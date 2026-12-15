import { statSync } from "node:fs";

const RECENT_WRITE_WINDOW_NS = 2_000_000_000n;

type PathRecord =
  | "missing"
  | "error"
  | readonly [dev: bigint, ino: bigint, size: bigint, mtimeNs: bigint];

export type RecordedPaths = ReadonlyMap<string, PathRecord>;

export interface RecordedSetup {
  readonly paths: RecordedPaths;
  readonly capturedAtNs: bigint;
}

function pathRecord(path: string): PathRecord {
  try {
    const stat = statSync(path, { bigint: true });
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs] as const;
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? error.code
        : undefined;
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "error";
  }
}

function samePathRecord(a: PathRecord, b: PathRecord): boolean {
  return Array.isArray(a) && Array.isArray(b)
    ? a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3]
    : a === b && a !== "error";
}

export class SetupFileRecorder {
  readonly #paths = new Map<string, PathRecord>();
  #incomplete = false;

  record(path: string): void {
    if (!this.#paths.has(path)) this.#paths.set(path, pathRecord(path));
  }

  unrecorded(): void {
    this.#incomplete = true;
  }

  finish(): RecordedSetup | undefined {
    if (this.#incomplete) return undefined;
    return {
      paths: new Map(this.#paths),
      capturedAtNs: BigInt(Date.now()) * 1_000_000n,
    };
  }
}

export function recordedPathsUnchanged(
  paths: RecordedPaths,
  capturedAtNs: bigint,
): boolean {
  for (const [path, recorded] of paths) {
    if (!samePathRecord(recorded, pathRecord(path))) return false;
    if (
      Array.isArray(recorded) &&
      recorded[3] + RECENT_WRITE_WINDOW_NS >= capturedAtNs
    )
      return false;
  }
  return true;
}
