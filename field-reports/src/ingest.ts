import {
  decodeFieldReportBatch,
  FIELD_REPORT_SCHEMA,
  MAX_BATCH_BYTES,
} from "./contract.ts";

type BoundValue = string | number | null;
export interface Statement {
  bind(...values: BoundValue[]): Statement;
}

export interface Database {
  prepare(sql: string): Statement;
  batch<T>(
    statements: Statement[],
  ): Promise<{ results: T[]; meta: { changes: number } }[]>;
}

export interface IngestEnv {
  DB: Database;
  HMAC_KEYS: string;
  RATE_LIMIT: { limit(input: { key: string }): Promise<{ success: boolean }> };
}

const INSERT_BATCH = `INSERT INTO ingest_batches (day, install_tag, digest, row_count)
  SELECT ?1, ?2, ?3, ?4
  WHERE NOT EXISTS (
    SELECT 1 FROM admission_days WHERE day = ?5 AND (
      (kind = 'ip' AND tag = ?6 AND batches >= 60) OR
      (kind = 'global' AND (batches >= 1000 OR rows + ?4 > 10000))
    )
  )
  ON CONFLICT (day, install_tag) DO NOTHING`;

const CHARGE_QUOTA = `WITH charges(kind, tag) AS (VALUES ('ip', ?4), ('global', 'global'))
  INSERT INTO admission_days (day, kind, tag, batches, rows)
  SELECT ?3, kind, tag, 1, ?5 FROM charges
  WHERE EXISTS (SELECT 1 FROM ingest_batches WHERE day = ?1 AND install_tag = ?2)
    AND NOT EXISTS (SELECT 1 FROM report_days WHERE day = ?1 AND install_tag = ?2)
  ON CONFLICT (day, kind, tag) DO UPDATE SET
    batches = batches + excluded.batches, rows = rows + excluded.rows`;

const INSERT_REPORTS = `INSERT INTO report_days
    (day, install_tag, fingerprint, kind, count, first_seen, last_seen, forge_version,
     os, harness, op, code, line)
  SELECT ?1, ?2, value ->> 'fingerprint', value ->> 'kind', value ->> 'count',
    value ->> 'firstSeen', value ->> 'lastSeen', value ->> 'forgeVersion',
    value ->> 'os', value ->> 'harness', value ->> 'op', value ->> 'code', value ->> 'line'
  FROM json_each(?3)
  WHERE EXISTS (SELECT 1 FROM ingest_batches WHERE day = ?1 AND install_tag = ?2)
    AND NOT EXISTS (SELECT 1 FROM report_days WHERE day = ?1 AND install_tag = ?2)`;

const CLEAR_USAGE = `DELETE FROM usage_daily WHERE day = ?1 AND install_tag = ?2
  AND EXISTS (SELECT 1 FROM ingest_batches
    WHERE day = ?1 AND install_tag = ?2 AND digest = ?3)`;
const INSERT_USAGE = `INSERT INTO usage_daily (day, install_tag, op, count)
  SELECT ?1, ?2, value ->> 'op', value ->> 'count' FROM json_each(?4)
  WHERE EXISTS (SELECT 1 FROM ingest_batches
    WHERE day = ?1 AND install_tag = ?2 AND digest = ?3)
  ON CONFLICT (day, install_tag, op) DO UPDATE SET count = excluded.count`;

const RECEIPT =
  "SELECT digest FROM ingest_batches WHERE day = ? AND install_tag = ?";
const encoder = new TextEncoder();
const hmac = { name: "HMAC", hash: "SHA-256" };

export function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

function keyFor(keyring: Record<string, unknown>, day: string): string {
  const epoch = Object.keys(keyring)
    .filter((key) => /^\d{4}-\d{2}-\d{2}$/.test(key) && key <= day)
    .sort()
    .at(-1);
  const secret = epoch && keyring[epoch];
  if (typeof secret !== "string" || !secret)
    throw new Error("missing HMAC key");
  return secret;
}

async function tag(
  keyring: Record<string, unknown>,
  day: string,
  scope: "ip" | "install",
  value: string,
) {
  const root = await crypto.subtle.importKey(
    "raw",
    encoder.encode(keyFor(keyring, day)),
    hmac,
    false,
    ["sign"],
  );
  const derived = await crypto.subtle.sign(
    "HMAC",
    root,
    encoder.encode(scope + ":" + day),
  );
  const key = await crypto.subtle.importKey("raw", derived, hmac, false, [
    "sign",
  ]);
  const signed = await crypto.subtle.sign("HMAC", key, encoder.encode(value));
  return Array.from(new Uint8Array(signed), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export function error(status: number, code: string): Response {
  return Response.json({ error: code }, { status });
}

export function isJson(request: Request): boolean {
  const type = request.headers.get("content-type");
  const encoding = request.headers.get("content-encoding");
  return (
    !!type &&
    /^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(type) &&
    (encoding === null || encoding.toLowerCase() === "identity")
  );
}

export async function boundedBody(
  request: Request,
  limit: number,
): Promise<Uint8Array | null> {
  if (Number(request.headers.get("content-length")) > limit) return null;
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const bytes = new Uint8Array(limit);
  let length = 0;
  try {
    for (;;) {
      const result: { done?: boolean; value?: unknown } = await reader.read();
      if (result.done) return bytes.subarray(0, length);
      const value = result.value;
      if (!(value instanceof Uint8Array)) throw new Error("invalid body chunk");
      if (length + value.byteLength > limit) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      bytes.set(value, length);
      length += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
}

export async function ingest(
  request: Request,
  env: IngestEnv,
  clock: () => number,
): Promise<Response> {
  if (!isJson(request)) return error(415, "unsupported_media_type");
  let decoded: Awaited<ReturnType<typeof decodeFieldReportBatch>>;
  let now: number;
  try {
    const bytes = await boundedBody(request, MAX_BATCH_BYTES);
    if (!bytes) return error(413, "payload_too_large");
    now = clock();
    decoded = await decodeFieldReportBatch(bytes, now);
  } catch {
    return error(400, "invalid_batch");
  }
  const ip = request.headers.get("cf-connecting-ip");
  if (!ip) return error(503, "unavailable");
  const {
    batch: { day, installId, reports, usage },
    digest,
  } = decoded;
  try {
    const today = utcDay(now);
    const keyring = JSON.parse(env.HMAC_KEYS) as Record<string, unknown>;
    const [install, rateInstall, rateIp] = await Promise.all([
      tag(keyring, day, "install", installId),
      tag(keyring, today, "install", installId),
      tag(keyring, today, "ip", ip),
    ]);
    const limits = await Promise.all([
      env.RATE_LIMIT.limit({ key: "install:" + rateInstall }),
      env.RATE_LIMIT.limit({ key: "ip:" + rateIp }),
    ]);
    if (limits.some((entry) => !entry.success))
      return error(429, "quota_exceeded");

    const db = env.DB;
    const statements: Statement[] = [
      db
        .prepare(INSERT_BATCH)
        .bind(day, install, digest, reports.length, today, rateIp),
      db
        .prepare(CHARGE_QUOTA)
        .bind(day, install, today, rateIp, reports.length),
      db.prepare(INSERT_REPORTS).bind(day, install, JSON.stringify(reports)),
    ];
    if (usage) {
      const entries = Object.entries(usage.opCounts).map(([op, count]) => ({
        op,
        count,
      }));
      statements.push(
        db.prepare(CLEAR_USAGE).bind(day, install, digest),
        db
          .prepare(INSERT_USAGE)
          .bind(day, install, digest, JSON.stringify(entries)),
      );
    }
    statements.push(db.prepare(RECEIPT).bind(day, install));
    const receipt = (await db.batch<{ digest: string }>(statements)).at(-1);
    const stored = receipt?.results[0]?.digest;
    if (!stored) return error(429, "quota_exceeded");
    if (stored !== digest) return error(409, "batch_conflict");
    return Response.json(
      { day, digest },
      { headers: { "x-forge-field-reports": FIELD_REPORT_SCHEMA } },
    );
  } catch {
    return error(503, "unavailable");
  }
}
