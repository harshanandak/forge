import type { SqlDatabase } from "../../src/ports/store.ts";
import { failed } from "./issue-commands.ts";
import { isStatePath } from "./state-access.ts";
import {
  PRAGMA_TABLE,
  registerRawStorage,
  TABLE_PROBE,
  type DurableStorage,
} from "./store.ts";

const stampedMarks = new WeakMap<DurableStorage, (value: boolean) => void>();

export const WORKER_FORMAT_VERSION = 2;
export const STORAGE_READER_VERSION = 3;
export const MIN_FORMAT_VAR = "FORGE_CLOUD_MIN_FORMAT_VERSION";
export const MIN_READER_RECORD = "min_reader_version";

const POSITIVE_INT = /^[1-9][0-9]{0,8}$/;
const MAX_FORMAT_VERSION = 999_999_999;
const INVALID_CONFIG = "Cloud Worker format guard configuration is invalid";
const BINARY_TOO_OLD =
  "Cloud Worker binary is older than the required format version";
const INVALID_MARKER = "Cloud project storage format marker is invalid";
const STORAGE_TOO_NEW =
  "Cloud Worker binary is older than the project storage format version";
const READ_STATEMENT = /^\s*(?:SELECT|VALUES|EXPLAIN)\b/i;
const WITH_STATEMENT = /^\s*WITH\b/i;
const WRITE_KEYWORD = /\b(?:INSERT|UPDATE|DELETE|REPLACE\s+INTO)\b/i;
const QUOTED_OR_COMMENT =
  /'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?\*\//g;
const MIN_READER_SCHEMA = `CREATE TABLE IF NOT EXISTS ${PRAGMA_TABLE} (name TEXT PRIMARY KEY, value INTEGER NOT NULL)`;
const MIN_READER_READ = `SELECT value FROM ${PRAGMA_TABLE} WHERE name=?`;
const MIN_READER_STAMP = `INSERT INTO ${PRAGMA_TABLE} (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value=MAX(value, excluded.value) WHERE value < excluded.value`;

export type FormatGuardResult =
  | { readonly ok: true; readonly requiredVersion: number | undefined }
  | {
      readonly ok: false;
      readonly reason: "invalid_config" | "invalid_marker" | "binary_too_old";
      readonly message: string;
    };

export function checkIngressFormat(
  env: Readonly<Record<string, unknown>>,
  supportedVersion = WORKER_FORMAT_VERSION,
): FormatGuardResult {
  const raw = env[MIN_FORMAT_VAR];
  if (raw === undefined || raw === "")
    return { ok: true, requiredVersion: undefined };
  let requiredVersion: number;
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 1 || raw > MAX_FORMAT_VERSION)
      return { ok: false, reason: "invalid_config", message: INVALID_CONFIG };
    requiredVersion = raw;
  } else if (typeof raw === "string" && POSITIVE_INT.test(raw)) {
    requiredVersion = Number(raw);
  } else {
    return { ok: false, reason: "invalid_config", message: INVALID_CONFIG };
  }
  if (!Number.isSafeInteger(requiredVersion) || requiredVersion < 1)
    return { ok: false, reason: "invalid_config", message: INVALID_CONFIG };
  if (requiredVersion > supportedVersion)
    return { ok: false, reason: "binary_too_old", message: BINARY_TOO_OLD };
  return { ok: true, requiredVersion };
}

export function checkStoredFormat(
  storage: DurableStorage,
  supportedVersion = STORAGE_READER_VERSION,
): FormatGuardResult {
  const mark = stampedMarks.get(storage);
  if (storage.sql.exec(TABLE_PROBE, PRAGMA_TABLE).toArray().length === 0) {
    mark?.(false);
    return { ok: true, requiredVersion: undefined };
  }
  const raw = storage.sql
    .exec(MIN_READER_READ, MIN_READER_RECORD)
    .toArray()[0]?.value;
  if (raw === undefined) {
    mark?.(false);
    return { ok: true, requiredVersion: undefined };
  }
  const stored = typeof raw === "bigint" ? Number(raw) : raw;
  if (
    typeof stored !== "number" ||
    !Number.isSafeInteger(stored) ||
    stored < 1 ||
    stored > MAX_FORMAT_VERSION
  )
    return { ok: false, reason: "invalid_marker", message: INVALID_MARKER };
  if (stored > supportedVersion)
    return { ok: false, reason: "binary_too_old", message: STORAGE_TOO_NEW };
  mark?.(stored >= WORKER_FORMAT_VERSION);
  return { ok: true, requiredVersion: stored };
}

function refusal(request: Request, message: string): Response {
  void request.body?.cancel().catch(() => undefined);
  const error = {
    code: "UNAVAILABLE",
    message,
    retry: "safe",
  } as const;
  return Response.json(
    isStatePath(request) ? failed(error) : { ok: false, error },
    { status: 503, headers: { "Cache-Control": "no-store" } },
  );
}

export function ingressFormatRefusal(
  request: Request,
  env: Readonly<Record<string, unknown>>,
  supportedVersion = WORKER_FORMAT_VERSION,
): Response | undefined {
  const checked = checkIngressFormat(env, supportedVersion);
  return checked.ok ? undefined : refusal(request, checked.message);
}

export function storageFormatRefusal(
  request: Request,
  storage: DurableStorage,
  supportedVersion = STORAGE_READER_VERSION,
): Response | undefined {
  const checked = checkStoredFormat(storage, supportedVersion);
  return checked.ok ? undefined : refusal(request, checked.message);
}

function readsOnly(statement: string): boolean {
  if (READ_STATEMENT.test(statement)) return true;
  return (
    WITH_STATEMENT.test(statement) &&
    !WRITE_KEYWORD.test(statement.replace(QUOTED_OR_COMMENT, " "))
  );
}

export function stampFormat(db: SqlDatabase, version: number) {
  db.exec(MIN_READER_SCHEMA);
  db.run(MIN_READER_STAMP, [MIN_READER_RECORD, version]);
}

export function formatStampedStorage(
  storage: DurableStorage,
  version = WORKER_FORMAT_VERSION,
): DurableStorage {
  let stamped = false;
  const stamp = () => {
    if (stamped) return;
    storage.sql.exec(MIN_READER_SCHEMA);
    storage.sql.exec(MIN_READER_STAMP, MIN_READER_RECORD, version);
    stamped = true;
  };
  const wrapped: DurableStorage = {
    get kv() {
      const { kv } = storage;
      return (
        kv && {
          put(key: string, value: unknown) {
            stamp();
            kv.put(key, value);
          },
        }
      );
    },
    sql: {
      exec: (statement, ...bindings) => {
        if (statement === MIN_READER_SCHEMA) return storage.sql.exec(statement);
        if (statement === MIN_READER_STAMP) {
          const result = storage.sql.exec(statement, ...bindings);
          stamped = true;
          return result;
        }
        if (!readsOnly(statement)) stamp();
        return storage.sql.exec(statement, ...bindings);
      },
    },
    transactionSync: (body) => {
      const before = stamped;
      try {
        return storage.transactionSync(body);
      } catch (error) {
        stamped = before;
        throw error;
      }
    },
    get sync() {
      return storage.sync?.bind(storage) as () => Promise<void>;
    },
    get: (key) => storage.get(key),
    put: (key, value) => {
      stamp();
      return storage.put(key, value);
    },
    delete: (key) => {
      stamp();
      return storage.delete(key);
    },
    get getAlarm() {
      return storage.getAlarm?.bind(storage) as () => Promise<number | null>;
    },
    get setAlarm() {
      return storage.setAlarm?.bind(storage) as (time: number) => Promise<void>;
    },
  };
  registerRawStorage(wrapped, storage);
  stampedMarks.set(wrapped, (value) => {
    stamped = value;
  });
  return wrapped;
}
