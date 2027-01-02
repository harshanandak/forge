import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSqliteStore,
  loadBinding,
} from "../../../src/adapters/store-sqlite/index.ts";

type Seen = { timeout: number; elapsedMs: number; busy: boolean };

async function withStore(
  run: (ctx: {
    probe: (busyTimeoutMs?: number) => Promise<{
      result: Awaited<ReturnType<ReturnType<typeof createSqliteStore>["open"]>>;
      seen: Seen[];
      openElapsedMs: number;
    }>;
    releaseLock: () => void;
  }) => Promise<void>,
): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "forge-inspect-wait-")));
  const path = join(root, "state.sqlite");
  writeFileSync(path, "");
  const connect = await loadBinding();
  const holder = connect(path, false);
  try {
    holder.exec(
      "PRAGMA journal_mode=DELETE; CREATE TABLE identity (id TEXT); INSERT INTO identity VALUES ('own'); BEGIN EXCLUSIVE",
    );
    const probe = async (busyTimeoutMs?: number) => {
      const seen: Seen[] = [];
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
            throw error;
          }
        },
      });
      const openElapsedMs = performance.now() - startedOpen;
      if (result.ok) await result.handle.close();
      return { result, seen, openElapsedMs };
    };
    await run({
      probe,
      releaseLock: () => {
        holder.exec("ROLLBACK");
      },
    });
  } finally {
    holder.close();
    rmSync(root, { recursive: true, force: true });
  }
}

test("inspection refuses a negative busyTimeoutMs before inspecting", async () => {
  await withStore(async ({ probe }) => {
    const invalid = await probe(-1);
    expect(invalid.result.ok).toBe(false);
    expect(invalid.seen).toEqual([]);
    if (!invalid.result.ok)
      expect(invalid.result.unavailable.reason).toContain(
        "Busy timeout must be a non-negative safe integer",
      );
  });
}, 5_000);

test("inspection treats busyTimeoutMs 0 as immediate busy on a locked store", async () => {
  await withStore(async ({ probe }) => {
    const zero = await probe(0);
    expect(zero.seen[0]?.busy).toBe(true);
    expect(zero.seen[0]?.timeout).toBe(0);
    expect(zero.openElapsedMs).toBeLessThan(2500);
  });
}, 5_000);

test("inspection waits for a 200 ms busyTimeoutMs on a locked store", async () => {
  await withStore(async ({ probe }) => {
    const short = await probe(200);
    expect(short.seen[0]?.busy).toBe(true);
    expect(short.seen[0]?.timeout).toBe(200);
    expect(short.seen[0]?.elapsedMs).toBeGreaterThanOrEqual(100);
    expect(short.seen[0]?.elapsedMs).toBeLessThan(2500);
    expect(short.openElapsedMs).toBeLessThan(2500);
  });
}, 10_000);

test("inspection uses the 5000 ms default busy_timeout when omitted", async () => {
  await withStore(async ({ probe, releaseLock }) => {
    releaseLock();
    const fallback = await probe();
    expect(fallback.result.ok).toBe(true);
    expect(fallback.seen[0]?.busy).toBe(false);
    expect(fallback.seen[0]?.timeout).toBe(5000);
  });
}, 5_000);
