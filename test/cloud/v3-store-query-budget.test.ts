import { expect, test } from "bun:test";
import { Project } from "../../cloud/src/project.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { checkpointV3 } from "../../cloud/src/v3-checkpoint.ts";
import {
  bindStorageRowCipher,
  storageRowCipher,
} from "../../cloud/src/v3-rows.ts";
import {
  appendV3Frames,
  MINIMUM_SNAPSHOT_BUCKETS,
  PAGES,
  publishV3,
  readV3Value,
} from "../../cloud/src/v3-store.ts";
import { fixture, newKey, probe, recovered } from "./v3-project.fixture.ts";

const timeout = 30_000;
const T0 = Date.parse("2026-12-19T00:00:00.000Z");

async function checkpointAll(f: ReturnType<typeof fixture>) {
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
      MINIMUM_SNAPSHOT_BUCKETS,
    );
    if (!result.more) return;
  }
  throw new Error("checkpoint did not finish within 12 turns");
}

function seedRecords(f: ReturnType<typeof fixture>, count: number) {
  const db = writableStore(f.storage);
  const image = recovered(db, f.seal());
  const frames = Array.from({ length: count }, (_, i) => {
    const value = {
      id: `work-${i + 1}`,
      title: `issue ${i + 1}`,
      status: "open",
      labels: [],
      dependsOn: [],
      createdAt: new Date(T0 + i).toISOString(),
    };
    return {
      operation: "fixture.put",
      time: T0 + i,
      events: [{ key: `r${i + 1}`, revision: 1, value }],
      changes: [{ key: `r${i + 1}`, value: { revision: 1, value } }],
    };
  });
  appendV3Frames(db, f.seal(), frames, () => image);
  publishV3(image);
}

function sameSnapshotPair(image: ReturnType<typeof recovered>) {
  const byPage = new Map<string, string[]>();
  for (const [key, slot] of image.entries.record) {
    if (!("page" in slot)) continue;
    const list = byPage.get(slot.page) ?? [];
    list.push(key);
    byPage.set(slot.page, list);
  }
  const pair = [...byPage.values()].find((keys) => keys.length >= 2);
  expect(pair).toBeDefined();
  return [pair![0]!, pair![1]!] as const;
}

test(
  "readV3Value checks openedPages LRU before SQLite on encrypted pages and refuses after cipher expiry",
  async () => {
    const statements: string[] = [];
    const f = fixture((sql) => statements.push(sql), {
      CLOUD_KEK_CURRENT: newKey(),
    });
    try {
      expect((await f.send(probe, {})).status).toBe(200);
      seedRecords(f, 48);
      await checkpointAll(f);

      const encryptedPages = f.db
        .query<{ n: number }, []>(
          `SELECT count(*) AS n FROM ${PAGES} WHERE typeof(body)='blob' AND id LIKE 'snapshot:%'`,
        )
        .get();
      expect(encryptedPages?.n).toBeGreaterThan(0);

      const db = writableStore(f.storage);
      const image = recovered(db, f.seal());
      const [firstKey, secondKey] = sameSnapshotPair(image);

      statements.length = 0;
      expect(readV3Value(db, image, "record", firstKey)).toBeDefined();
      const coldPageQueries = statements.filter((sql) =>
        sql.includes(`FROM ${PAGES}`),
      );
      expect(coldPageQueries).toHaveLength(1);
      expect(coldPageQueries[0]).not.toContain("substr(");

      statements.length = 0;
      expect(readV3Value(db, image, "record", secondKey)).toBeDefined();
      const warmPageQueries = statements.filter((sql) =>
        sql.includes(`FROM ${PAGES}`),
      );
      expect(warmPageQueries).toHaveLength(0);

      const bound = storageRowCipher(f.storage)!;
      expect(bound).toBeDefined();
      bindStorageRowCipher(f.storage, {
        ...bound,
        kekId: "arn:aws:kms:us-east-1:111122223333:key/test",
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

test(
  "readV3Value keeps bounded substr reads for unencrypted plaintext snapshot pages",
  async () => {
    const statements: string[] = [];
    const f = fixture((sql) => statements.push(sql));
    try {
      expect((await f.send(probe, {})).status).toBe(200);
      seedRecords(f, 48);
      await checkpointAll(f);

      const db = writableStore(f.storage);
      const image = recovered(db, f.seal());
      const [firstKey] = sameSnapshotPair(image);

      statements.length = 0;
      expect(readV3Value(db, image, "record", firstKey)).toBeDefined();
      const pageQueries = statements.filter((sql) =>
        sql.includes(`FROM ${PAGES}`),
      );
      expect(pageQueries).toHaveLength(1);
      expect(pageQueries[0]).toContain("substr(");
    } finally {
      f.db.close();
    }
  },
  timeout,
);
