import { expect, test } from "bun:test";
import { writableStore } from "../../cloud/src/store.ts";
import {
  blockEffect,
  validateBlockManifest,
} from "../../src/blocks/cloud/hosted-records.ts";
import { invokeV3Block, showV3Block } from "../../cloud/src/v3-block-reads.ts";
import { listMcpV3Issues, showMcpV3Issue } from "../../cloud/src/v3-reads.ts";
import { observeV3Work } from "../../cloud/src/v3-store.ts";
import { fixture, probe, recovered } from "./v3-project.fixture.ts";

const timeout = 30_000;
const T0 = Date.parse("2026-12-19T00:00:00.000Z");

async function blockFixture(blockCount: number) {
  const f = fixture();
  expect((await f.send(probe, {})).status).toBe(200);
  const db = writableStore(f.storage);
  const work = observeV3Work(db);
  const image = recovered(db, f.seal());
  for (let i = 0; i < blockCount; i++) {
    for (const version of ["1.0.0", "1.2.0"]) {
      const manifest = validateBlockManifest({
        id: `example.org/blk-${i}`,
        version,
        operations: [
          {
            name: "ping",
            description: "Ping",
            inputSchema: { type: "object", properties: {} },
          },
        ],
      })!;
      const slot = blockEffect(manifest, T0).writes[0]!;
      image.entries.block.set(slot.key, { value: slot.value });
    }
  }
  return { f, db, image, work };
}

test(
  "showV3Block and invokeV3Block read only the single target block slot in O(1)",
  async () => {
    const { f, db, image, work } = await blockFixture(10);
    try {
      work.reset();
      const versioned = showV3Block(db, image, {
        id: "example.org/blk-7",
        version: "1.0.0",
      });
      expect(versioned.version).toBe("1.0.0");
      expect(work.snapshot()["reads.memory.block"]).toBe(1);

      work.reset();
      const latest = showV3Block(db, image, { id: "example.org/blk-7" });
      expect(latest.version).toBe("1.2.0");
      expect(work.snapshot()["reads.memory.block"]).toBe(1);

      work.reset();
      expect(() =>
        invokeV3Block(db, image, {
          id: "example.org/blk-3",
          version: "1.2.0",
          operation: "ping",
        }),
      ).toThrow(/runs locally/);
      expect(work.snapshot()["reads.memory.block"]).toBe(1);
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "showMcpV3Issue and listMcpV3Issues read each returned issue lease once",
  async () => {
    const f = fixture();
    try {
      expect((await f.send(probe, {})).status).toBe(200);
      const db = writableStore(f.storage);
      const work = observeV3Work(db);
      const image = recovered(db, f.seal());
      for (let i = 0; i < 6; i++) {
        const id = `work-${i + 1}`;
        const createdAt = new Date(T0 + i).toISOString();
        image.entries.record.set(`r${i + 1}`, {
          revision: 1,
          updatedAt: createdAt,
          value: {
            id,
            kind: "task",
            title: `issue ${i + 1}`,
            status: "open",
            labels: [],
            dependsOn: [],
            createdAt,
          },
        });
        image.entries.lease.set(`issue:${id}`, {
          revision: 1,
          value: {
            subject: `issue:${id}`,
            generation: 1,
            holder: {
              actor: { kind: "agent", id: `agent-${i + 1}` },
              session: { id: `session-${i + 1}` },
            },
            expiresAt: new Date(T0 + 3_600_000).toISOString(),
          },
        });
      }

      const leaseReads = () => {
        const counts = work.snapshot();
        return (
          (counts["reads.memory.lease"] ?? 0) +
          (counts["reads.buffer.lease"] ?? 0) +
          (counts["reads.sql.lease"] ?? 0) +
          (counts["reads.missing.lease"] ?? 0)
        );
      };

      work.reset();
      const shown = showMcpV3Issue(db, image, { id: "forge-1" }, T0, "forge");
      expect(shown.leaseState).toMatchObject({
        generation: 1,
        released: false,
        expired: false,
      });
      expect(leaseReads()).toBe(1);

      work.reset();
      const listed = listMcpV3Issues(db, image, { limit: 6 }, T0, "forge");
      expect(listed.items).toHaveLength(6);
      expect(listed.items.every((item) => "leaseState" in item)).toBe(true);
      expect(leaseReads()).toBe(6);
    } finally {
      f.db.close();
    }
  },
  timeout,
);
