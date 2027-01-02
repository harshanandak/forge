import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { timingSafeEqual } from "node:crypto";
import { storageOf } from "../../cloud/conformance/storage.ts";
import { writableStore } from "../../cloud/src/store.ts";
import {
  appendStreams,
  BATCH_SIZE,
  EPOCH_CHANGED,
  forgetStreamRequests,
  initializeStreams,
  readStreams,
  type StreamItem,
} from "../../cloud/src/stream-store.ts";
import { openStreamOutbox } from "../../src/assembly/stream-outbox.ts";
import { archivedCheck } from "../../cloud/src/v3-checkpoint.ts";
import { sealOf } from "../../cloud/src/v3-seal.ts";
import { provisionV3, unavailable } from "../../cloud/src/v3-store.ts";
import {
  authorizeV3Token,
  issueV3Token,
  revokeV3Token,
} from "../../cloud/src/v3-tokens.ts";
import { tokenParts } from "../../cloud/src/tokens.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const env = { FORGE_HOME_STREAMS: "1" };
const destination = { origin: "https://example.test", project: "p" };
const edit = {
  scope: "project",
  kind: "log",
  block: "io.example/test",
  name: "events",
  author: "laptop",
  body: "null",
} as const;
const item = (sequence: number) => ({ ...edit, device: "laptop", sequence });
const actions = fc.array(
  fc.constantFrom(
    "publish",
    "retry",
    "reorder",
    "lost",
    "restart",
    "epoch",
    "revoke",
  ),
  { maxLength: 14 },
);
const runs = process.env.CI ? { numRuns: 24, seed: 2413 } : { numRuns: 24 };
function home() {
  const sql = new Database(":memory:");
  const db = writableStore(storageOf(sql).storage);
  return { db, sql };
}

test("lost and reordered receipts preserve one effect and increasing order across restarts and refuse revoked writes", async () => {
  await fc.assert(
    fc.asyncProperty(actions, async (steps) => {
      const root = mkdtempSync(join(tmpdir(), "stream-property-"));
      let sql: Database | undefined;
      let box: Awaited<ReturnType<typeof openStreamOutbox>> | undefined;
      let cleanupError: unknown;
      try {
        const opened = home();
        sql = opened.sql;
        const { db } = opened;
        const seal = sealOf(
          { V3_SEAL_KEY: Buffer.alloc(32, 7).toString("base64url") },
          "stream-test",
        );
        const image = provisionV3(
          db,
          seal,
          false,
          archivedCheck(db, {
            admit: () => {
              throw new Error("unused");
            },
            failure: unavailable,
          }),
        );
        const now = 1800000000000;
        const issued = await issueV3Token(
          db,
          seal,
          {
            device: "laptop",
            session: "run",
            agent: null,
            harness: null,
            ttlMs: 60000,
          },
          now,
        );
        const parts = await tokenParts(String(issued.token));
        let revoked = false;
        initializeStreams(db);
        const epoch = String(db.get("SELECT epoch FROM stream_home")?.epoch);
        const open = () => openStreamOutbox(root, "laptop", epoch, destination);
        box = await open();
        let published = 0,
          confirmed = 0,
          saved = 0;
        for (const step of [
          ...steps,
          "lost",
          "restart",
          "retry",
          "revoke",
          "publish",
          "retry",
        ]) {
          if (step === "restart") {
            await box.close();
            box = undefined;
            box = await open();
          } else if (step === "publish") {
            box.enqueue("queue", edit);
            published++;
          } else if (step === "revoke") {
            if (!revoked)
              revokeV3Token(db, seal, parts.id, now + 2, () => image);
            revoked = true;
          } else {
            if (step === "reorder" || step === "lost") {
              box.enqueue("queue", edit);
              published++;
            }
            if (step === "reorder") {
              box.enqueue("queue", edit);
              published++;
            }
            const drain = box.drain({
              ...destination,
              epoch: () =>
                Promise.resolve(step === "epoch" ? "replacement" : epoch),
              appendIfEpoch(expected: string, items: readonly StreamItem[]) {
                const receipts = appendStreams(
                  db,
                  env,
                  items,
                  undefined,
                  () => {
                    authorizeV3Token(db, seal, parts, now + 3);
                  },
                  expected,
                ).map((r, i) => ({
                  ...r,
                  device: "laptop",
                  sequence: items[i]!.sequence,
                }));
                if (step === "lost") throw new Error("lost answer");
                return Promise.resolve(
                  step === "reorder" ? receipts.reverse() : receipts,
                );
              },
            });
            if (step === "epoch")
              await expect(drain).rejects.toThrow(EPOCH_CHANGED);
            else if (revoked && published > confirmed)
              await expect(drain).rejects.toThrow("Token was revoked");
            else {
              saved = published;
              if (step === "lost" || step === "reorder")
                await expect(drain).rejects.toThrow(
                  step === "lost" ? "lost answer" : "Unexpected home receipt",
                );
              else {
                expect(await drain).toBe(saved);
                confirmed = saved;
              }
            }
          }
          expect(box.waiting().map((w) => w.item.sequence)).toEqual(
            Array.from(
              { length: published - confirmed },
              (_, i) => confirmed + i + 1,
            ),
          );
          const page = readStreams(db);
          if (page.restart) throw new Error("unexpected restart");
          expect(page.changes.map((c) => [c.txSeq, c.item.sequence])).toEqual(
            Array.from({ length: saved }, (_, i) => [i + 1, i + 1]),
          );
        }
      } finally {
        const cleanup: (() => void | Promise<void>)[] = [
          () => box?.close(),
          () => sql?.close(),
          () => rmSync(root, { recursive: true, force: true }),
        ];
        for (const step of cleanup) {
          try {
            await step();
          } catch (error) {
            cleanupError ??= error;
          }
        }
      }
      if (cleanupError !== undefined)
        throw cleanupError instanceof Error
          ? cleanupError
          : new Error(
              typeof cleanupError === "string"
                ? cleanupError
                : "Cleanup failed",
              { cause: cleanupError },
            );
    }),
    runs,
  );
}, 30_000);

test("retained replies replay exactly and expired requests require a sequence check", async () => {
  await fc.assert(
    fc.property(
      fc.integer({ min: 1, max: 32 }),
      fc.integer({ min: 1, max: BATCH_SIZE }),
      (expired, offset) => {
        const { sql, db } = home();
        try {
          const write = (sequence: number) =>
            appendStreams(db, env, [item(sequence)])[0];
          for (let i = 1; i <= expired; i++) write(i);
          const receipts = appendStreams(
            db,
            env,
            Array.from({ length: BATCH_SIZE }, (_, i) => item(expired + i + 1)),
          );
          forgetStreamRequests(db, "laptop");
          expect(write(expired + offset)).toEqual(receipts[offset - 1]);
          expect(() => write(expired)).toThrow("Stream sequence must increase");
          expect(db.get("SELECT txSeq FROM stream_home")?.txSeq).toBe(
            expired + BATCH_SIZE,
          );
        } finally {
          sql.close();
        }
      },
    ),
    runs,
  );
}, 10000);
