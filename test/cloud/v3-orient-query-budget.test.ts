import { expect, test } from "bun:test";
import { writableStore } from "../../cloud/src/store.ts";
import { digestValue } from "../../src/core/config/pointer.ts";
import {
  commentAuthorProofs,
  commentAuthorTrust,
} from "../../cloud/src/v3-author-trust.ts";
import {
  orientMcpV3Issue,
  ORIENT_MAX_BYTES,
} from "../../cloud/src/v3-orient.ts";
import { observeV3Work } from "../../cloud/src/v3-store.ts";
import { fixture, probe, recovered } from "./v3-project.fixture.ts";

const timeout = 30_000;
const T0 = Date.parse("2026-12-19T00:00:00.000Z");

test(
  "commentAuthorProofs incrementally scans only newly added outcome slots when head advances",
  async () => {
    const f = fixture();
    try {
      expect((await f.send(probe, {})).status).toBe(200);
      const db = writableStore(f.storage);
      const work = observeV3Work(db);
      const image = recovered(db, f.seal());
      const ownerId = "oauth-owner:user-1";
      const principal = digestValue(["owner", ownerId, ownerId]);

      for (let i = 1; i <= 15; i++) {
        image.entries.outcome.set(`o${i}`, {
          revision: 1,
          value: {
            time: T0 + i,
            outcome: {
              id: `o${i}`,
              status: "ok",
              scope: { family: "command", principal },
              result: { commentId: `comment:work-1:${i}` },
            },
          },
        });
      }
      image.head = 15;

      work.reset();
      const first = commentAuthorProofs(db, image, [
        {
          commentId: "comment:work-1:1",
          updatedBy: { kind: "agent", id: ownerId },
        },
      ]);
      expect(
        commentAuthorTrust(
          "comment:work-1:1",
          { kind: "agent", id: ownerId },
          first,
        ),
      ).toBe("member");
      expect(work.snapshot()["reads.memory.outcome"]).toBe(15);

      image.entries.outcome.set("o16", {
        revision: 1,
        value: {
          time: T0 + 16,
          outcome: {
            id: "o16",
            status: "ok",
            scope: { family: "command", principal },
            result: { commentId: "comment:work-1:16" },
          },
        },
      });
      image.head = 16;

      work.reset();
      const second = commentAuthorProofs(db, image, [
        {
          commentId: "comment:work-1:16",
          updatedBy: { kind: "agent", id: ownerId },
        },
      ]);
      expect(
        commentAuthorTrust(
          "comment:work-1:16",
          { kind: "agent", id: ownerId },
          second,
        ),
      ).toBe("member");
      expect(work.snapshot()["reads.memory.outcome"]).toBe(1);

      image.entries.outcome.delete("o16");
      image.head = 17;
      work.reset();
      const rebuilt = commentAuthorProofs(db, image, [
        {
          commentId: "comment:work-1:16",
          updatedBy: { kind: "agent", id: ownerId },
        },
      ]);
      expect(
        commentAuthorTrust(
          "comment:work-1:16",
          { kind: "agent", id: ownerId },
          rebuilt,
        ),
      ).toBe("claimed");
      expect(work.snapshot()["reads.memory.outcome"]).toBe(15);
    } finally {
      f.db.close();
    }
  },
  timeout,
);

test(
  "orientMcpV3Issue reads record and lease once, indexes links and comments, and bounds overflow packets",
  async () => {
    const f = fixture();
    try {
      expect((await f.send(probe, {})).status).toBe(200);
      const db = writableStore(f.storage);
      const work = observeV3Work(db);
      const image = recovered(db, f.seal());
      const createdAt = new Date(T0).toISOString();

      image.entries.record.set("r1", {
        revision: 1,
        updatedAt: createdAt,
        value: {
          id: "work-1",
          kind: "task",
          title: "Overflow orient test",
          body: "B".repeat(900),
          status: "open",
          labels: ["perf"],
          dependsOn: [],
          createdAt,
        },
      });
      image.entries.lease.set("issue:work-1", {
        revision: 1,
        value: {
          subject: "issue:work-1",
          generation: 1,
          holder: {
            actor: { kind: "agent", id: "agent-1" },
            session: { id: "session-1" },
          },
          expiresAt: new Date(T0 + 3_600_000).toISOString(),
        },
      });
      image.entries.link.set("l1.1", {
        revision: 1,
        value: {
          id: "work-1",
          relation: "delivers",
          url: "https://github.com/harshanandak/forge/pull/1539",
          updatedAt: createdAt,
          updatedBy: { kind: "agent", id: "agent-1" },
        },
      });
      for (let i = 1; i <= 18; i++) {
        image.entries.comment.set(`c1.${i}`, {
          revision: 1,
          value: {
            id: "work-1",
            body: `comment-${i} ${"x".repeat(220)}`,
            updatedAt: new Date(T0 + i).toISOString(),
          },
        });
      }
      image.head = 20;

      work.reset();
      const packet = orientMcpV3Issue(
        db,
        image,
        { id: "forge-1" },
        T0,
        "forge",
      );
      const counts = work.snapshot();
      expect(counts["reads.memory.record"]).toBe(1);
      expect(counts["reads.memory.lease"]).toBe(1);
      expect(
        new TextEncoder().encode(JSON.stringify(packet)).length,
      ).toBeLessThanOrEqual(ORIENT_MAX_BYTES);
      expect(packet.omitted?.length ?? 0).toBeGreaterThan(0);

      image.entries.link.set("l1.2", {
        revision: 1,
        value: {
          id: "work-1",
          relation: "references",
          url: "https://github.com/harshanandak/forge/pull/1535",
          updatedAt: createdAt,
          updatedBy: { kind: "agent", id: "agent-1" },
        },
      });
      image.head = 21;
      const updated = orientMcpV3Issue(
        db,
        image,
        { id: "forge-1" },
        T0,
        "forge",
      );
      expect(updated.pack).toContain("pull/1535");
    } finally {
      f.db.close();
    }
  },
  timeout,
);
