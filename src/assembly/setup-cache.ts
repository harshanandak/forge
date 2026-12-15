import { pathRecord, type PathRecord } from "../adapters/fs/index.ts";

const RECENT_WRITE_WINDOW_NS = 2_000_000_000n;

export type RecordedPaths = ReadonlyMap<string, PathRecord>;

export interface PathRecordReader {
  read(path: string, parent?: boolean): PathRecord;
}

export class PathRecordCache implements PathRecordReader {
  readonly #records = new Map<string, PathRecord>();

  read(path: string, parent = false): PathRecord {
    const key = `${parent ? "parent" : "full"}\0${path}`;
    const found = this.#records.get(key);
    if (found !== undefined) return found;
    const record = pathRecord(path, parent);
    this.#records.set(key, record);
    return record;
  }

  clear(): void {
    this.#records.clear();
  }
}

const directPathRecords: PathRecordReader = { read: pathRecord };

export interface RecordedSetup {
  readonly paths: RecordedPaths;
  readonly capturedAtNs: bigint;
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === "error" || b === "error") return false;
  return Array.isArray(a) && Array.isArray(b)
    ? a.length === b.length &&
        a.every((value, index) => sameValue(value, b[index]))
    : a === b;
}

function samePathRecord(a: PathRecord, b: PathRecord): boolean {
  return sameValue(a, b);
}

function parentRecord(record: PathRecord): boolean {
  return Array.isArray(record) && record.length === 3;
}

export class SetupFileRecorder {
  readonly #paths = new Map<string, PathRecord>();
  readonly #records: PathRecordReader;
  #incomplete = false;

  constructor(records: PathRecordReader = directPathRecords) {
    this.#records = records;
  }

  record(path: string, parent = false): void {
    const found = this.#paths.get(path);
    if (found === undefined || (!parent && parentRecord(found)))
      this.#paths.set(path, this.#records.read(path, parent));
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
  records: PathRecordReader = directPathRecords,
): boolean {
  const recent = (value: unknown): boolean =>
    Array.isArray(value) &&
    typeof value[3] === "bigint" &&
    value[3] + RECENT_WRITE_WINDOW_NS >= capturedAtNs;
  for (const [path, recorded] of paths) {
    if (!samePathRecord(recorded, records.read(path, parentRecord(recorded))))
      return false;
    if (recent(recorded) || (Array.isArray(recorded) && recent(recorded[4])))
      return false;
  }
  return true;
}
