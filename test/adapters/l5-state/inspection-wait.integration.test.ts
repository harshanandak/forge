import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSqliteStore,
  loadBinding,
} from "../../../src/adapters/store-sqlite/index.ts";

test("inspection waits for the caller's busyTimeoutMs and keeps the default when omitted", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "forge-inspect-wait-")));
  const path = join(root, "state.sqlite");
  writeFileSync(path, "");
  const connect = await loadBinding();
  const holder = connect(path, false);
  try {
    holder.exec(
      "PRAGMA journal_mode=DELETE; CREATE TABLE identity (id TEXT); INSERT INTO identity VALUES ('own'); BEGIN EXCLUSIVE",
    );
    const probe = async (busyTimeoutMs?: number, releaseOnBusy = false) => {
      const seen: { timeout: number; elapsedMs: number; busy: boolean }[] = [];
      const startedOpen = performance.now();
      const result = await createSqliteStore(root).open({
        path,
        readOnly: false,
        ...(busyTimeoutMs === undefined ? {} : { busyTimeoutMs }),
        verifyExisting(db) {
          const timeout = Number(db.get("PRAGMA busy_timeout")?.timeout);
          const started = performance.now();
          try {
            expect(db.get("SELECT id FROM identity")?.id).toBe("own");
            seen.push({
              timeout,
              elapsedMs: performance.now() - started,
              busy: false,
            });
          } catch (error) {
            seen.push({
              timeout,
              elapsedMs: performance.now() - started,
              busy: true,
            });
            if (releaseOnBusy) holder.exec("ROLLBACK");
            throw error;
          }
        },
      });
      const openElapsedMs = performance.now() - startedOpen;
      if (result.ok) await result.handle.close();
      return { result, seen, openElapsedMs };
    };

    const invalid = await probe(-1);
    expect(invalid.result.ok).toBe(false);
    expect(invalid.seen).toEqual([]);
    if (!invalid.result.ok)
      expect(invalid.result.unavailable.reason).toContain(
        "Busy timeout must be a non-negative safe integer",
      );

    const short = await probe(200);
    expect(short.seen[0]?.busy).toBe(true);
    expect(short.seen[0]?.timeout).toBe(200);
    expect(short.seen[0]?.elapsedMs).toBeGreaterThanOrEqual(100);
    expect(short.seen[0]?.elapsedMs).toBeLessThan(2500);
    expect(short.openElapsedMs).toBeLessThan(2500);

    const fallback = await probe(undefined, true);
    expect(fallback.seen[0]?.busy).toBe(true);
    expect(fallback.seen[0]?.timeout).toBe(5000);
    expect(fallback.seen[0]?.elapsedMs).toBeGreaterThanOrEqual(3500);
  } finally {
    holder.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
