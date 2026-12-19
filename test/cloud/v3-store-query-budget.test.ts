import { randomBytes } from "node:crypto";
import { expect, test } from "bun:test";
import { Project } from "../../cloud/src/project.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { checkpointV3 } from "../../cloud/src/v3-checkpoint.ts";
import { bindStorageRowCipher } from "../../cloud/src/v3-rows.ts";
import {
  DIRECTORY_BATCH_PAGES,
  PAGES,
  readV3Value,
} from "../../cloud/src/v3-store.ts";
import { fixture, probe, recovered } from "./v3-project.fixture.ts";

const timeout = 30_000;
const T0 = Date.parse("2026-12-19T00:00:00.000Z");

async function checkpointAll(
  f: ReturnType<typeof fixture>,
  minimumBuckets?: number,
) {
  const db = writableStore(f.storage);
  for (let turn = 0; turn < 12; turn++) {
    const result = await checkpointV3(
      db,
      f.seal(),
      f.storage,
      undefined,
      () => undefined,
      Project.admitLeaseRequest,
      undefined,
      undefined,
      undefined,
      minimumBuckets ?? DIRECTORY_BATCH_PAGES,
      minimumBuckets,
    );
    if (!result.more) return;
  }
  throw new Error("checkpoint did not finish within 12 turns");
}

function recordFrames(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    operation: "issue.create",
    time: T0 + i,
    events: [
      {
        key: `r${i + 1}`,
        value: {
          id: `work-${i + 1}`,
          title: `issue ${i + 1}`,
          status: "open",
          labels: [],
          dependsOn: [],
          createdAt: new Date(T0 + i).toISOString(),
        },
        revision: 1,
        updatedAt: new Date(T0 + i).toISOString(),
      },
    ],
  }));
}

test(
  "recoverV3 batches directory page reads into ceil(pages / DIRECTORY_BATCH_PAGES) SQLite queries",
  async () => {
    const statements: string[] = [];
    const f = fixture((sql) => statements.push(sql));
    try {
      expect((await f.send(probe, {})).status).toBe(200);
      expect(
        (await f.send(`${probe}/commits`, { frames: recordFrames(48) })).status,
      ).toBe(200);
      await checkpointAll(f, DIRECTORY_BATCH_PAGES * 2);

      statements.length = 0;
      const image = recovered(writableStore(f.storage), f.seal());
      const directoryPages = image.root.pages.filter(
        (page) => page.kind === "directory",
      );
      expect(directoryPages.length).toBeGreaterThan(DIRECTORY_BATCH_PAGES);
      const directoryBodyQueries = statements.filter(
        (sql) => sql.includes(`FROM ${PAGES}`) && sql.includes("WHERE id IN ("),
      );
      const singleDirectoryQueries = statements.filter(
        (sql) => sql.includes(`FROM ${PAGES}`) && sql.includes("WHERE id=?"),
      );
      expect(singleDirectoryQueries).toHaveLength(0);
      expect(directoryBodyQueries).toHaveLength(
        Math.ceil(directoryPages.length / DIRECTORY_BATCH_PAGES),
      );
      expect(image.entries.record.size).toBe(48);
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "readV3Value checks openedPages LRU before SQLite on encrypted pages and refuses after cipher expiry",
  async () => {
    const statements: string[] = [];
    const f = fixture((sql) => statements.push(sql));
    try {
      const activeCipher = {
        project: "a",
        scope: "do-1",
        version: 1,
        key: new Uint8Array(randomBytes(32)),
        kekId: "arn:aws:kms:us-east-1:111122223333:key/test",
        cacheDeadline: Date.now() + 60_000,
      };
      bindStorageRowCipher(f.storage, activeCipher);
      expect((await f.send(probe, {})).status).toBe(200);
      expect(
        (await f.send(`${probe}/commits`, { frames: recordFrames(48) })).status,
      ).toBe(200);
      await checkpointAll(f, DIRECTORY_BATCH_PAGES);

      const db = writableStore(f.storage);
      const image = recovered(db, f.seal());
      const byPage = new Map<string, string[]>();
      for (const [key, slot] of image.entries.record) {
        if (!("page" in slot)) continue;
        const list = byPage.get(slot.page) ?? [];
        list.push(key);
        byPage.set(slot.page, list);
      }
      const pair = [...byPage.values()].find((keys) => keys.length >= 2);
      expect(pair).toBeDefined();
      const firstKey = pair![0]!;
      const secondKey = pair![1]!;

      statements.length = 0;
      const first = readV3Value(db, image, "record", firstKey);
      expect(first).toBeDefined();
      const coldPageQueries = statements.filter((sql) =>
        sql.includes(`FROM ${PAGES}`),
      );
      expect(coldPageQueries).toHaveLength(1);
      expect(coldPageQueries[0]).not.toContain("substr(");

      statements.length = 0;
      const second = readV3Value(db, image, "record", secondKey);
      expect(second).toBeDefined();
      const warmPageQueries = statements.filter((sql) =>
        sql.includes(`FROM ${PAGES}`),
      );
      expect(warmPageQueries).toHaveLength(0);

      bindStorageRowCipher(f.storage, {
        ...activeCipher,
        cacheDeadline: Date.now() - 1,
      });
      image.values.clear();
      image.valueCacheBytes = 0;
      expect(() => readV3Value(db, image, "record", firstKey)).toThrow(
        "The project data key cannot be unwrapped by the configured key",
      );
    } finally {
      f.db.close();
    }
  },
  timeout,
);
