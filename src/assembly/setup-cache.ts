import { statSync } from "node:fs";

const RECENT_WRITE_WINDOW_NS = 2_000_000_000n;
const NS_PER_MS = 1_000_000n;

type PathRecord =
  | { readonly kind: "missing" }
  | { readonly kind: "error" }
  | {
      readonly kind: "present";
      readonly dev: bigint;
      readonly ino: bigint;
      readonly size: bigint;
      readonly mtimeNs: bigint;
    };

export type RecordedPaths = ReadonlyMap<string, PathRecord>;

export interface RecordedSetup {
  readonly paths: RecordedPaths;
  readonly capturedAtNs: bigint;
}

function clockNs(): bigint {
  return BigInt(Date.now()) * NS_PER_MS;
}

function pathRecord(path: string): PathRecord {
  try {
    const stat = statSync(path, { bigint: true });
    return {
      kind: "present",
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mtimeNs: stat.mtimeNs,
    };
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? error.code
        : undefined;
    return code === "ENOENT" || code === "ENOTDIR"
      ? { kind: "missing" }
      : { kind: "error" };
  }
}

function samePathRecord(a: PathRecord, b: PathRecord): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "missing" && b.kind === "missing") return true;
  if (a.kind !== "present" || b.kind !== "present") return false;
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs
  );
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
    return { paths: new Map(this.#paths), capturedAtNs: clockNs() };
  }
}

export function recordedPathsUnchanged(
  paths: RecordedPaths,
  capturedAtNs: bigint,
): boolean {
  for (const [path, recorded] of paths) {
    if (!samePathRecord(recorded, pathRecord(path))) return false;
    if (
      recorded.kind === "present" &&
      recorded.mtimeNs + RECENT_WRITE_WINDOW_NS >= capturedAtNs
    )
      return false;
  }
  return true;
}
