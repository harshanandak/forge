import { cpus } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import type { SqlDatabase, SqlRow, SqlValue } from "../../src/ports/store.ts";

export interface OpMetrics {
  readonly sqlStmts: number;
  readonly sqlByVerb: Record<string, number>;
  readonly txCount: number;
  readonly rowsReturned: number;
  readonly rowBodyBytes: number;
  readonly jsonParseCalls: number;
  readonly jsonParseBytes: number;
  readonly jsonStringifyCalls: number;
  readonly jsonStringifyBytes: number;
  readonly rssBytes: number;
  readonly peakRssBytes: number;
  readonly fsWriteOps: number;
  readonly fsReadOps: number;
}

export interface Counter {
  sqlStmts: number;
  sqlByVerb: Record<string, number>;
  txCount: number;
  rowsReturned: number;
  rowBodyBytes: number;
  jsonParseCalls: number;
  jsonParseBytes: number;
  jsonStringifyCalls: number;
  jsonStringifyBytes: number;
  reset(): void;
}

export function createCounter(): Counter {
  const counter: Counter = {
    sqlStmts: 0,
    sqlByVerb: {},
    txCount: 0,
    rowsReturned: 0,
    rowBodyBytes: 0,
    jsonParseCalls: 0,
    jsonParseBytes: 0,
    jsonStringifyCalls: 0,
    jsonStringifyBytes: 0,
    reset() {
      counter.sqlStmts = 0;
      counter.sqlByVerb = {};
      counter.txCount = 0;
      counter.rowsReturned = 0;
      counter.rowBodyBytes = 0;
      counter.jsonParseCalls = 0;
      counter.jsonParseBytes = 0;
      counter.jsonStringifyCalls = 0;
      counter.jsonStringifyBytes = 0;
    },
  };
  return counter;
}

function recordSql(counter: Counter, sql: string): void {
  counter.sqlStmts += 1;
  const trimmed = sql.trimStart();
  const verb = trimmed.split(/\s+/, 1)[0]?.toUpperCase() ?? "OTHER";
  const table = /\b(?:FROM|INTO|UPDATE)\s+([a-z0-9_]+)/i.exec(trimmed)?.[1];
  const key = table ? `${verb}:${table}` : verb;
  counter.sqlByVerb[key] = (counter.sqlByVerb[key] ?? 0) + 1;
}

function recordRow(counter: Counter, row: SqlRow | undefined): void {
  if (!row) return;
  counter.rowsReturned += 1;
  for (const field of ["body", "result", "fingerprint"]) {
    const val = row[field];
    if (typeof val === "string") {
      counter.rowBodyBytes += Buffer.byteLength(val);
    }
  }
}

export function wrapCountedDb(raw: SqlDatabase, counter: Counter): SqlDatabase {
  const wrapped: SqlDatabase = {
    exec(sql: string) {
      recordSql(counter, sql);
      return raw.exec(sql);
    },
    run(sql: string, params?: readonly SqlValue[]) {
      recordSql(counter, sql);
      return raw.run(sql, params);
    },
    get(sql: string, params?: readonly SqlValue[]) {
      recordSql(counter, sql);
      const row = raw.get(sql, params);
      recordRow(counter, row);
      return row;
    },
    all(sql: string, params?: readonly SqlValue[]) {
      recordSql(counter, sql);
      const rows = raw.all(sql, params);
      for (const row of rows) recordRow(counter, row);
      return rows;
    },
    prepare(sql: string, params?: readonly SqlValue[]) {
      const stmt = raw.prepare!(sql, params);
      return {
        columnCount: stmt.columnCount,
        all() {
          recordSql(counter, sql);
          const rows = stmt.all();
          for (const row of rows) recordRow(counter, row);
          return rows;
        },
        run() {
          recordSql(counter, sql);
          return stmt.run();
        },
      };
    },
    transaction<T>(body: () => T): T {
      counter.txCount += 1;
      return raw.transaction(body);
    },
  };
  if (raw.readSnapshot) {
    wrapped.readSnapshot = raw.readSnapshot.bind(raw);
  }
  if (raw.withoutBusyWait) {
    wrapped.withoutBusyWait = raw.withoutBusyWait.bind(raw);
  }
  return wrapped;
}

export function withJsonCounters<T>(counter: Counter, fn: () => T): T {
  const origParse = JSON.parse;
  const origStringify = JSON.stringify;
  JSON.parse = function (
    text: string,
    reviver?: Parameters<typeof JSON.parse>[1],
  ) {
    counter.jsonParseCalls += 1;
    if (typeof text === "string") {
      counter.jsonParseBytes += Buffer.byteLength(text);
    }
    return origParse.call(JSON, text, reviver) as unknown;
  } as typeof JSON.parse;
  JSON.stringify = function (
    value: unknown,
    replacer?: Parameters<typeof JSON.stringify>[1],
    space?: Parameters<typeof JSON.stringify>[2],
  ) {
    counter.jsonStringifyCalls += 1;
    const out = origStringify.call(JSON, value, replacer as never, space);
    if (typeof out === "string") {
      counter.jsonStringifyBytes += Buffer.byteLength(out);
    }
    return out;
  } as typeof JSON.stringify;
  try {
    return fn();
  } finally {
    JSON.parse = origParse;
    JSON.stringify = origStringify;
  }
}

export async function withJsonCountersAsync<T>(
  counter: Counter,
  fn: () => Promise<T>,
): Promise<T> {
  const origParse = JSON.parse;
  const origStringify = JSON.stringify;
  JSON.parse = function (
    text: string,
    reviver?: Parameters<typeof JSON.parse>[1],
  ) {
    counter.jsonParseCalls += 1;
    if (typeof text === "string") {
      counter.jsonParseBytes += Buffer.byteLength(text);
    }
    return origParse.call(JSON, text, reviver) as unknown;
  } as typeof JSON.parse;
  JSON.stringify = function (
    value: unknown,
    replacer?: Parameters<typeof JSON.stringify>[1],
    space?: Parameters<typeof JSON.stringify>[2],
  ) {
    counter.jsonStringifyCalls += 1;
    const out = origStringify.call(JSON, value, replacer as never, space);
    if (typeof out === "string") {
      counter.jsonStringifyBytes += Buffer.byteLength(out);
    }
    return out;
  } as typeof JSON.stringify;
  try {
    return await fn();
  } finally {
    JSON.parse = origParse;
    JSON.stringify = origStringify;
  }
}

export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[idx]!;
}

export function runnerInfo() {
  const list = cpus();
  return {
    os: `${process.platform}-${process.arch}`,
    cpu: list[0]?.model ?? "unknown",
    cpus: list.length,
    node: process.version,
    bun:
      typeof globalThis === "object" && "Bun" in globalThis
        ? ((globalThis as { Bun?: { version?: string } }).Bun?.version ??
          "unknown")
        : "none",
  };
}

export function emitBench(payload: Record<string, unknown>): void {
  process.stdout.write(
    `BENCH ${JSON.stringify({ ...payload, runner: runnerInfo() })}\n`,
  );
}

export function measureSync(
  name: string,
  meta: Record<string, unknown>,
  counter: Counter,
  fn: () => unknown,
  options: { warmup?: number; samples?: number } = {},
): void {
  const warmup = options.warmup ?? 1;
  const samples = options.samples ?? 5;
  for (let i = 0; i < warmup; i++) {
    fn();
  }
  const times: number[] = [];
  let captured: OpMetrics | undefined;
  for (let i = 0; i < samples; i++) {
    counter.reset();
    const ru0 = process.resourceUsage();
    const t0 = performance.now();
    withJsonCounters(counter, fn);
    const dt = performance.now() - t0;
    const ru1 = process.resourceUsage();
    times.push(dt);
    if (i === samples - 1) {
      captured = {
        sqlStmts: counter.sqlStmts,
        sqlByVerb: { ...counter.sqlByVerb },
        txCount: counter.txCount,
        rowsReturned: counter.rowsReturned,
        rowBodyBytes: counter.rowBodyBytes,
        jsonParseCalls: counter.jsonParseCalls,
        jsonParseBytes: counter.jsonParseBytes,
        jsonStringifyCalls: counter.jsonStringifyCalls,
        jsonStringifyBytes: counter.jsonStringifyBytes,
        rssBytes: process.memoryUsage().rss,
        peakRssBytes: ru1.maxRSS * 1024,
        fsWriteOps: ru1.fsWrite - ru0.fsWrite,
        fsReadOps: ru1.fsRead - ru0.fsRead,
      };
    }
  }
  const sorted = [...times].sort((a, b) => a - b);
  emitBench({
    name,
    ...meta,
    samples,
    minMs: Number(sorted[0]!.toFixed(3)),
    medianMs: Number(percentile(sorted, 50).toFixed(3)),
    p95Ms: Number(percentile(sorted, 95).toFixed(3)),
    ...captured,
  });
}

export async function measureAsync(
  name: string,
  meta: Record<string, unknown>,
  counter: Counter,
  fn: () => Promise<unknown>,
  options: { warmup?: number; samples?: number } = {},
): Promise<void> {
  const warmup = options.warmup ?? 1;
  const samples = options.samples ?? 5;
  for (let i = 0; i < warmup; i++) {
    await fn();
  }
  const times: number[] = [];
  let captured: OpMetrics | undefined;
  for (let i = 0; i < samples; i++) {
    counter.reset();
    const ru0 = process.resourceUsage();
    const t0 = performance.now();
    await withJsonCountersAsync(counter, fn);
    const dt = performance.now() - t0;
    const ru1 = process.resourceUsage();
    times.push(dt);
    if (i === samples - 1) {
      captured = {
        sqlStmts: counter.sqlStmts,
        sqlByVerb: { ...counter.sqlByVerb },
        txCount: counter.txCount,
        rowsReturned: counter.rowsReturned,
        rowBodyBytes: counter.rowBodyBytes,
        jsonParseCalls: counter.jsonParseCalls,
        jsonParseBytes: counter.jsonParseBytes,
        jsonStringifyCalls: counter.jsonStringifyCalls,
        jsonStringifyBytes: counter.jsonStringifyBytes,
        rssBytes: process.memoryUsage().rss,
        peakRssBytes: ru1.maxRSS * 1024,
        fsWriteOps: ru1.fsWrite - ru0.fsWrite,
        fsReadOps: ru1.fsRead - ru0.fsRead,
      };
    }
  }
  const sorted = [...times].sort((a, b) => a - b);
  emitBench({
    name,
    ...meta,
    samples,
    minMs: Number(sorted[0]!.toFixed(3)),
    medianMs: Number(percentile(sorted, 50).toFixed(3)),
    p95Ms: Number(percentile(sorted, 95).toFixed(3)),
    ...captured,
  });
}

export const benchCrypto = {
  randomUUID: () => randomUUID(),
  sha256: (text: string) => createHash("sha256").update(text).digest("hex"),
};

export function seedRecord(
  db: SqlDatabase,
  namespace: string,
  key: string,
  value: unknown,
  actor: { kind: "agent"; id: string },
  at: string,
  seq: number,
  revision = 1,
): number {
  const record = {
    namespace,
    key,
    revision,
    value,
    updatedAt: at,
    updatedBy: actor,
  };
  const event = {
    type: `${namespace}:record.updated@1`,
    namespace,
    key,
    revision,
    at,
    actor,
    data: value,
  };
  db.run(
    "INSERT INTO state_records(namespace,key,revision,body) VALUES (?,?,?,?)",
    [namespace, key, revision, JSON.stringify(record)],
  );
  db.run(
    "INSERT INTO state_events(sequence,namespace,key,body) VALUES (?,?,?,?)",
    [seq, namespace, key, JSON.stringify(event)],
  );
  return seq + 1;
}
