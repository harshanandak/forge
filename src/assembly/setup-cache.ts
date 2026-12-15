import { pathRecord, type PathRecord } from "../adapters/fs/index.ts";

const RECENT_WRITE_WINDOW_NS = 2_000_000_000n;

export type RecordedPaths = ReadonlyMap<string, PathRecord>;

export type ReadPathRecord = typeof pathRecord;

export function rememberedPathRecords(): ReadPathRecord {
  const records = new Map<string, PathRecord>();
  return (path, parent = false) => {
    const key = `${parent}\0${path}`;
    const found = records.get(key) ?? pathRecord(path, parent);
    records.set(key, found);
    return found;
  };
}

export interface RecordedSetup {
  readonly paths: RecordedPaths;
  readonly capturedAtNs: bigint;
}

function samePathRecord(a: PathRecord, b: PathRecord): boolean {
  return typeof a === "string" || typeof b === "string"
    ? a === b
    : a.length === b.length && a.every((value, index) => value === b[index]);
}

function parentRecord(record: PathRecord): boolean {
  return Array.isArray(record) && record.length === 3;
}

export class SetupFileRecorder {
  readonly #paths = new Map<string, PathRecord>();
  readonly #read: ReadPathRecord;
  #incomplete = false;

  constructor(read: ReadPathRecord = pathRecord) {
    this.#read = read;
  }

  record(path: string, parent = false): void {
    const found = this.#paths.get(path);
    if (found === undefined || (!parent && parentRecord(found)))
      this.#paths.set(path, this.#read(path, parent));
  }

  unrecorded(): void {
    this.#incomplete = true;
  }

  merge(other: SetupFileRecorder | undefined): void {
    if (other === undefined) return;
    for (const [path, record] of other.#paths) {
      const found = this.#paths.get(path);
      if (found === undefined || (parentRecord(found) && !parentRecord(record)))
        this.#paths.set(path, record);
    }
  }

  finish(): RecordedSetup | undefined {
    if (this.#incomplete || [...this.#paths.values()].includes("refused"))
      return undefined;
    return {
      paths: new Map(this.#paths),
      capturedAtNs: BigInt(Date.now()) * 1_000_000n,
    };
  }
}

export function recordedPathsUnchanged(
  paths: RecordedPaths,
  capturedAtNs: bigint,
  read: ReadPathRecord = pathRecord,
): boolean {
  for (const [path, recorded] of paths) {
    if (!samePathRecord(recorded, read(path, parentRecord(recorded))))
      return false;
    if (
      typeof recorded !== "string" &&
      recorded.length === 5 &&
      recorded[3] + RECENT_WRITE_WINDOW_NS >= capturedAtNs
    )
      return false;
  }
  return true;
}
