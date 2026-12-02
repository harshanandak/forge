import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import * as processes from "../../../src/adapters/process/index.ts";
import { lockHostIdentity } from "../../../src/adapters/fs/clone-files.ts";
import type { StateOwner } from "../../../src/core/state/index.ts";
import { digest } from "../../../src/core/trust/index.ts";
import {
  actor,
  body,
  claim,
  fingerprint,
  loadJournal,
  posting,
  withAllocation,
} from "./delivery-journal-fixture.ts";
import { reportFixture, withDeviceReportState } from "./fixtures.ts";
import { ok } from "./probes.ts";

const work = {
  source: { builtin: "forge/work" },
  config: { idPrefix: "fixture" },
};

test("delivery journals the allocated comment key before the append and verifies it by exact read", async () => {
  using f = reportFixture();
  f.configure({ work });
  await f.withAssembly(async ({ call }) => {
    const id = String(
      ok(await call("issue.create", { title: "Fixture issue" })).id,
    );
    await withDeviceReportState(f.device, async (state) => {
      const owner = (await state.open(true))!;
      let allocated: string | undefined;
      const reply = await withAllocation(
        (key, project) => {
          expect(project.get("forge/work", key)).toBeUndefined();
          owner.put(
            posting,
            fingerprint,
            {
              ...claim,
              status: "uncertain",
              commentId: key,
            },
            actor,
            { expectRevision: 0 },
          );
          allocated = key;
        },
        () => call("issue.comment", { id, body }),
      );
      expect(allocated, "delivery journal received the allocator key").toBe(
        String(ok(reply).commentId),
      );
      const { openReportJournal } = await loadJournal();
      const records = ok(await call("issue.comments", { id }))
        .records as ReturnType<StateOwner["list"]>;
      const readers: string[] = [];
      const journal = openReportJournal(owner, fingerprint);
      const reader = {
        get: (_namespace: string, key: string) => {
          readers.push(key);
          return records.find((record) => record.key === key);
        },
      };
      expect(
        journal.reconcile(reader, digest("different target"), id),
      ).toBeUndefined();
      expect(journal.reconcile(reader, claim.target, id)).toBe(allocated);
      expect(readers).toEqual([allocated!]);
    });
  });
}, 30_000);

test("a stale claim from another process aborts the numbered comment append", async () => {
  using f = reportFixture();
  f.configure({ work });
  await f.withAssembly(async ({ call }) => {
    const id = String(
      ok(await call("issue.create", { title: "Fixture issue" })).id,
    );
    await withDeviceReportState(f.device, async (state) => {
      const owner = (await state.open(true))!;
      const ready = Promise.withResolvers<void>();
      const result = Promise.withResolvers<unknown>();
      const worker = fileURLToPath(
        new URL("delivery-journal-worker.ts", import.meta.url),
      );
      const child = Bun.spawn([process.execPath, worker, f.device, f.root], {
        ipc(message: unknown) {
          if (message === "claim observed") ready.resolve();
          else result.resolve(message);
        },
        windowsHide: true,
      });
      const exited = child.exited.then(() => {
        throw new Error("Claim worker exited before replying");
      });
      try {
        await Promise.race([ready.promise, exited]);
        const winner = owner.put(
          posting,
          fingerprint,
          { ...claim, revision: 2, status: "pending" },
          actor,
          { expectRevision: owner.get(posting, fingerprint)?.revision ?? 0 },
        );
        const started = processes.processStartTime(child.pid);
        child.send("competing claim committed");
        expect(
          await Promise.race([result.promise, exited]),
          "stale journal CAS refuses the append",
        ).toMatchObject({
          ok: false,
          error: { code: "REVISION_CONFLICT" },
        });
        expect(await child.exited).toBe(0);
        expect(owner.get(posting, fingerprint)).toEqual(winner);
        expect(ok(await call("issue.comments", { id })).records).toEqual([]);
        const { openReportJournal } = await loadJournal();
        const holder = {
          pid: child.pid,
          machine: lockHostIdentity(),
          started: started ?? null,
        };
        const active = (scope: string | undefined) => {
          const current = owner.get(posting, fingerprint)!;
          owner.put(
            posting,
            fingerprint,
            { ...claim, ...holder, status: "pending", scope: scope ?? null },
            actor,
            { expectRevision: current.revision },
          );
          return openReportJournal(owner, fingerprint).active;
        };
        expect(active("different namespace")).toBe(true);
        const scope: () => string | undefined = Reflect.get(
          processes,
          "processScope",
        );
        expect(active(scope())).toBe(false);
      } finally {
        if (child.exitCode === null) child.kill();
        await child.exited;
      }
    });
  });
}, 30_000);
