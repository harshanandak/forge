import { Buffer } from "node:buffer";
import { timingSafeEqual } from "node:crypto";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { digestValue } from "../../src/core/config/pointer.ts";
import { unwrapKey, wrapKey } from "../../src/core/e2ee/envelope.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";

export const V3_DEK = "cloud_v3_dek";
const KEY_BYTES = 32;
const CACHE_TTL_MS = 300_000;
const CACHE_MAX = 2;
const CUSTOMER_UNWRAP_BEFORE_MS = 60_000;

const CREATE = `CREATE TABLE IF NOT EXISTS ${V3_DEK} (version INTEGER PRIMARY KEY CHECK(version>0), kek_id TEXT NOT NULL, wrapped TEXT NOT NULL, created_at INTEGER NOT NULL, retired_at INTEGER)`;
const ACTIVE = `SELECT version, kek_id, wrapped FROM ${V3_DEK} WHERE retired_at IS NULL ORDER BY version DESC LIMIT 1`;

export type DekScope = { readonly project: string; readonly scope: string };
export type Dek = {
  readonly version: number;
  readonly key: Uint8Array;
  readonly kekId: string;
  readonly cacheDeadline: number | undefined;
};

export interface KeyWrapPort {
  readonly kekId: string;
  wrap(dek: Uint8Array, context: readonly (string | number)[]): Promise<string>;
  unwrap(
    kekId: string,
    wrapped: string,
    context: readonly (string | number)[],
  ): Promise<Uint8Array>;
}

const kekUnavailable = () =>
  new ForgeFailure({
    code: "KMS_UNAVAILABLE",
    message: "The project data key cannot be unwrapped by the configured key",
    retry: "never",
  });

function kekOf(text: unknown, name: string) {
  const key =
    typeof text === "string" ? Buffer.from(text, "base64url") : undefined;
  if (
    key === undefined ||
    key.length !== KEY_BYTES ||
    key.toString("base64url") !== text
  )
    throw new ForgeFailure({
      code: "UNAVAILABLE",
      message: `${name} is not 32 bytes of base64url`,
      retry: "never",
    });
  const id = digestValue(["forge/tier1/kek-id/v1", text]).slice(7, 23);
  return { id: `kek-${id}`, key: new Uint8Array(key) };
}

export function platformKeyWrap(
  env: Readonly<Record<string, unknown>>,
): KeyWrapPort | undefined {
  if (env.CLOUD_KEK_CURRENT === undefined) return undefined;
  const current = kekOf(env.CLOUD_KEK_CURRENT, "CLOUD_KEK_CURRENT");
  const keys = [current];
  if (env.CLOUD_KEK_PREVIOUS !== undefined)
    keys.push(kekOf(env.CLOUD_KEK_PREVIOUS, "CLOUD_KEK_PREVIOUS"));
  return {
    kekId: current.id,
    wrap: async (dek, context) =>
      JSON.stringify(await wrapKey(current.key, context, dek)),
    async unwrap(kekId, wrapped, context) {
      const kek = keys.find((candidate) => candidate.id === kekId);
      if (kek === undefined) throw kekUnavailable();
      try {
        return await unwrapKey(
          kek.key,
          context,
          JSON.parse(wrapped) as unknown,
        );
      } catch {
        throw kekUnavailable();
      }
    },
  };
}

export class DekCache {
  readonly #entries = new Map<string, { key: Uint8Array; until: number }>();
  readonly now: () => number;
  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  entry(id: string): { key: Uint8Array; until: number } | undefined {
    const entry = this.#entries.get(id);
    if (entry === undefined) return undefined;
    if (entry.until > this.now()) return entry;
    this.#entries.delete(id);
    return undefined;
  }

  get(id: string): Uint8Array | undefined {
    return this.entry(id)?.key;
  }

  remove(id: string): void {
    this.#entries.delete(id);
  }

  set(id: string, key: Uint8Array): number {
    this.#entries.delete(id);
    while (this.#entries.size >= CACHE_MAX)
      this.#entries.delete(this.#entries.keys().next().value!);
    const until = this.now() + CACHE_TTL_MS;
    this.#entries.set(id, { key, until });
    return until;
  }

  clear() {
    this.#entries.clear();
  }
}

export const contextOf = (scope: DekScope, version: number, kekId: string) => [
  "forge/tier1/dek/v1",
  scope.project,
  scope.scope,
  version,
  kekId,
];

export const dekCacheId = (scope: DekScope, version: number, kekId: string) =>
  JSON.stringify([scope.project, scope.scope, version, kekId]);

type DekRow = { version: number; kek_id: string; wrapped: string };

const hasTable = (db: SqlDatabase) =>
  db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", [
    V3_DEK,
  ]) !== undefined;
const activeRow = (db: SqlDatabase) =>
  hasTable(db) ? (db.get(ACTIVE) as DekRow | undefined) : undefined;

export function hasDekRow(db: SqlDatabase): boolean {
  return activeRow(db) !== undefined;
}

export function activeDekBinding(
  db: SqlDatabase,
): { version: number; kekId: string } | undefined {
  const row = activeRow(db);
  return row === undefined
    ? undefined
    : { version: row.version, kekId: row.kek_id };
}

export async function activeDek(
  db: SqlDatabase,
  wrap: KeyWrapPort,
  cache: DekCache,
  scope: DekScope,
  now: number,
): Promise<Dek> {
  let row = activeRow(db);
  if (row === undefined) {
    const version = 1;
    const key = crypto.getRandomValues(new Uint8Array(KEY_BYTES));
    const wrapped = await wrap.wrap(key, contextOf(scope, version, wrap.kekId));
    db.exec(CREATE);
    db.run(
      `INSERT OR IGNORE INTO ${V3_DEK} (version, kek_id, wrapped, created_at, retired_at) VALUES (?, ?, ?, ?, NULL)`,
      [version, wrap.kekId, wrapped, now],
    );
    row = activeRow(db)!;
  }
  const id = dekCacheId(scope, row.version, row.kek_id);
  const platform = row.kek_id.startsWith("kek-");
  const cached = cache.entry(id);
  if (cached !== undefined) {
    if (platform || cached.until - cache.now() >= CUSTOMER_UNWRAP_BEFORE_MS)
      return {
        version: row.version,
        key: cached.key,
        kekId: row.kek_id,
        cacheDeadline: platform ? undefined : cached.until,
      };
    cache.remove(id);
  }
  const key = await wrap.unwrap(
    row.kek_id,
    row.wrapped,
    contextOf(scope, row.version, row.kek_id),
  );
  const until = cache.set(id, key);
  return {
    version: row.version,
    key,
    kekId: row.kek_id,
    cacheDeadline: platform ? undefined : until,
  };
}

export async function rewrapDeks(
  db: SqlDatabase,
  wrap: KeyWrapPort,
  cache: DekCache,
  scope: DekScope,
): Promise<number> {
  if (!hasTable(db)) return 0;
  const stale = db.all(
    `SELECT version, kek_id, wrapped FROM ${V3_DEK} WHERE kek_id<>? ORDER BY version`,
    [wrap.kekId],
  ) as readonly DekRow[];
  const updates: {
    wrapped: string;
    version: number;
    kekId: string;
    key: Uint8Array;
  }[] = [];
  for (const row of stale) {
    const key = await wrap.unwrap(
      row.kek_id,
      row.wrapped,
      contextOf(scope, row.version, row.kek_id),
    );
    const context = contextOf(scope, row.version, wrap.kekId);
    const wrapped = await wrap.wrap(key, context);
    const opened = await wrap.unwrap(wrap.kekId, wrapped, context);
    if (opened.length !== key.length || !timingSafeEqual(opened, key))
      throw kekUnavailable();
    updates.push({ wrapped, version: row.version, kekId: row.kek_id, key });
  }
  if (updates.length === 0) return 0;
  db.transaction(() => {
    for (const { wrapped, version, kekId } of updates)
      db.run(
        `UPDATE ${V3_DEK} SET kek_id=?, wrapped=? WHERE version=? AND kek_id=?`,
        [wrap.kekId, wrapped, version, kekId],
      );
  });
  cache.clear();
  const active = activeRow(db);
  const updated = updates.find(({ version }) => version === active?.version);
  if (active !== undefined && updated !== undefined)
    cache.set(dekCacheId(scope, active.version, wrap.kekId), updated.key);
  return updates.length;
}
