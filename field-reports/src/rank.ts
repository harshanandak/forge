import { createHash, timingSafeEqual } from "node:crypto";
import { parseJsonWithUniqueNames } from "../../src/contract/json-unique-names.ts";
import { MAX_COUNT } from "./contract.ts";
import { boundedBody, error, isJson, utcDay } from "./ingest.ts";
import type { Database } from "./ingest.ts";

const DISTINCT_MINIMUM = 3;
const DAILY_BUDGET = 5;
const PAGE_SIZE = 100;
const FINGERPRINT = /^fp1:[0-9a-f]{64}$/;

const RANK = `WITH scores AS (
    SELECT day, fingerprint, COUNT(DISTINCT install_tag) AS installs,
      MIN(SUM(count), ?3) AS occurrences, MIN(kind) AS kind, MIN(line) AS line
    FROM report_days WHERE day >= date(?1, '-8 days') AND day < ?1
    GROUP BY day, fingerprint
  )
  INSERT INTO daily_rank (day, fingerprint, installs, occurrences, kind, line, rank, status)
  SELECT scores.day, scores.fingerprint, scores.installs, scores.occurrences, scores.kind, scores.line,
    ROW_NUMBER() OVER (
      PARTITION BY scores.day ORDER BY scores.installs DESC, scores.occurrences DESC, scores.fingerprint
    ),
    CASE WHEN scores.installs < ?2 THEN 'observed' ELSE COALESCE(keys.state, 'pending') END
  FROM scores LEFT JOIN promotion_keys AS keys ON keys.fingerprint = scores.fingerprint WHERE true
  ON CONFLICT (day, fingerprint) DO UPDATE SET
    installs = excluded.installs, occurrences = excluded.occurrences, kind = excluded.kind,
    line = excluded.line, rank = excluded.rank, status = excluded.status
  WHERE daily_rank.installs <> excluded.installs OR daily_rank.occurrences <> excluded.occurrences
    OR daily_rank.kind <> excluded.kind OR daily_rank.rank <> excluded.rank OR daily_rank.status <> excluded.status`;

const PROMOTE = `WITH eligible AS (
    SELECT *, ROW_NUMBER() OVER (
      PARTITION BY fingerprint ORDER BY installs DESC, occurrences DESC, day DESC
    ) AS preference
    FROM daily_rank WHERE status = 'pending' AND day >= date(?1, '-90 days') AND day < ?1
      AND NOT EXISTS (SELECT 1 FROM promotion_keys WHERE fingerprint = daily_rank.fingerprint)
  )
  INSERT INTO promotion_keys (fingerprint, qualifying_day, ready_day, installs, occurrences, kind, line)
  SELECT fingerprint, day, ?1, installs, occurrences, kind, line
  FROM eligible WHERE preference = 1
  ORDER BY installs DESC, occurrences DESC, day DESC, fingerprint
  LIMIT MAX(0, ?2 - COALESCE((SELECT used FROM promotion_budget WHERE day = ?1), 0))`;

const EXPIRE_BATCHES = `DELETE FROM ingest_batches WHERE rowid IN (
  SELECT rowid FROM ingest_batches WHERE day < date(?, '-30 days') ORDER BY day LIMIT 2000
)`;
const EXPIRE_ADMISSIONS = `DELETE FROM admission_days WHERE rowid IN (
  SELECT rowid FROM admission_days
  WHERE day < CASE kind WHEN 'ip' THEN date(?1, '-2 days') ELSE date(?1, '-30 days') END
  ORDER BY day LIMIT 4000
)`;
const EXPIRE_RANKS = `DELETE FROM daily_rank WHERE rowid IN (
  SELECT rowid FROM daily_rank WHERE day < date(?, '-90 days') ORDER BY day LIMIT 20000
)`;
const EXPIRE_USAGE = `DELETE FROM usage_daily WHERE rowid IN (
  SELECT rowid FROM usage_daily WHERE day < date(?, '-30 days') ORDER BY day LIMIT 2000
)`;

const USAGE_ROLLUP = `SELECT day, op, COUNT(DISTINCT install_tag) AS installs,
    SUM(count) AS total FROM usage_daily
  WHERE day >= date(?1, '-30 days') AND day < ?1 AND count > 0
  GROUP BY day, op
  HAVING COUNT(DISTINCT install_tag) >= ?2
  ORDER BY day, installs DESC, total DESC, op
  LIMIT ?3`;

export async function rankDaily(db: Database, now: number): Promise<void> {
  const today = utcDay(now);
  await db.batch([
    db.prepare(RANK).bind(today, DISTINCT_MINIMUM, MAX_COUNT),
    db.prepare(PROMOTE).bind(today, DAILY_BUDGET),
    db
      .prepare(
        `UPDATE daily_rank SET status = 'ready' WHERE status = 'pending' AND fingerprint IN
      (SELECT fingerprint FROM promotion_keys WHERE ready_day = ?)`,
      )
      .bind(today),
  ]);
}

export async function expireReports(db: Database, now: number): Promise<void> {
  const today = utcDay(now);
  for (let chunk = 0; chunk < 4; chunk++) {
    const outcomes = await db.batch([
      db.prepare(EXPIRE_BATCHES).bind(today),
      db.prepare(EXPIRE_ADMISSIONS).bind(today),
      db.prepare(EXPIRE_RANKS).bind(today),
      db.prepare(EXPIRE_USAGE).bind(today),
    ]);
    if (outcomes.every(({ meta }) => meta.changes === 0)) return;
  }
}

export interface UsageRollupRow {
  day: string;
  op: string;
  installs: number;
  total: number;
}

export async function usageRollup(
  db: Database,
  now: number,
): Promise<UsageRollupRow[]> {
  const [page] = await db.batch<UsageRollupRow>([
    db.prepare(USAGE_ROLLUP).bind(utcDay(now), DISTINCT_MINIMUM, PAGE_SIZE),
  ]);
  return page?.results ?? [];
}

const CANDIDATES = `SELECT fingerprint, qualifying_day AS day, installs, occurrences, kind, line,
    'unknown' AS op, 'unknown' AS code
  FROM promotion_keys WHERE state = 'ready' AND fingerprint > ? ORDER BY fingerprint LIMIT ?`;

function hash(value: string) {
  return createHash("sha256").update(value).digest();
}

export async function admin(
  request: Request,
  url: URL,
  token: string | undefined,
  db: Database,
  clock: () => number,
) {
  const authorization = request.headers.get("authorization");
  if (
    !token ||
    !authorization ||
    !timingSafeEqual(hash(authorization), hash("Bearer " + token))
  ) {
    return error(401, "unauthorized");
  }
  if (url.pathname === "/v1/admin/candidates") {
    if (request.method !== "GET") return error(405, "method_not_allowed");
    const after = url.searchParams.get("after");
    if (after !== null && !FINGERPRINT.test(after))
      return error(400, "invalid_cursor");
    const [page] = await db.batch<{ fingerprint: string }>([
      db.prepare(CANDIDATES).bind(after ?? "", PAGE_SIZE + 1),
    ]);
    const candidates = page?.results.slice(0, PAGE_SIZE) ?? [];
    const next = page?.results[PAGE_SIZE]
      ? candidates.at(-1)?.fingerprint
      : null;
    return Response.json(
      { candidates, next },
      { headers: { "cache-control": "no-store" } },
    );
  }

  if (request.method !== "POST") return error(405, "method_not_allowed");
  if (!isJson(request)) return error(415, "unsupported_media_type");
  let input: unknown;
  try {
    const bytes = await boundedBody(request, 256);
    if (!bytes) return error(413, "payload_too_large");
    input = parseJsonWithUniqueNames(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
  } catch {
    return error(400, "invalid_ack");
  }
  if (
    !input ||
    typeof input !== "object" ||
    Object.keys(input).length !== 1 ||
    !("fingerprint" in input) ||
    typeof input.fingerprint !== "string" ||
    !FINGERPRINT.test(input.fingerprint)
  ) {
    return error(400, "invalid_ack");
  }
  const fingerprint = input.fingerprint;
  const [ack] = await db.batch([
    db
      .prepare(
        `UPDATE promotion_keys SET state = 'acknowledged', acknowledged_at = COALESCE(acknowledged_at, ?)
      WHERE fingerprint = ? RETURNING fingerprint`,
      )
      .bind(new Date(clock()).toISOString(), fingerprint),
    db
      .prepare(
        "UPDATE daily_rank SET status = 'acknowledged' WHERE fingerprint = ? AND status = 'ready'",
      )
      .bind(fingerprint),
  ]);
  return ack?.results.length
    ? new Response(null, { status: 204 })
    : error(404, "not_found");
}
