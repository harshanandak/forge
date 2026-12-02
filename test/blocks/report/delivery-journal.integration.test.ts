import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { lockHostIdentity } from "../../../src/adapters/fs/clone-files.ts";
import type { StateOwner } from "../../../src/core/state/index.ts";
import { digest } from "../../../src/core/trust/index.ts";
import {
  actor,
  body,
  claim,
  fingerprint,
  posting,
  withAllocation,
} from "./delivery-journal-fixture.ts";
import { reportFixture, withDeviceReportState } from "./fixtures.ts";
import { ok } from "./probes.ts";

const work = {
  source: { builtin: "forge/work" },
  config: { idPrefix: "fixture" },
};

async function loadJournal() {
  const url = new URL(
    "../../../dist/src/assembly/report-journal.js",
    import.meta.url,
  );
  return (await import(url.href)) as {
    openReportJournal: (
      device: StateOwner,
      key: string,
    ) => {
      readonly active: boolean;
      reconcile(
        reader: Pick<StateOwner, "get">,
        target: string,
        issue: string,
      ): string | undefined;
    };
  };
}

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
      const before = owner.put(
        posting,
        fingerprint,
        { ...claim, status: "pending" },
        actor,
        { expectRevision: 0 },
      );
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
            { expectRevision: before.revision },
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
      expect(readers).toEqual([]);
      expect(journal.reconcile(reader, claim.target, id)).toBe(allocated);
      expect(readers).toEqual([allocated!]);
      const altered = {
        ...records[0]!,
        value: { id: "work-1", body: "Altered body" },
      };
      expect(
        journal.reconcile({ get: () => altered }, claim.target, id),
      ).toBeUndefined();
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
      const initial = owner.put(
        posting,
        fingerprint,
        { ...claim, status: "pending" },
        actor,
        { expectRevision: 0 },
      );
      const ready = Promise.withResolvers<void>();
      const result = Promise.withResolvers<unknown>();
      const worker = fileURLToPath(
        new URL("delivery-journal-worker.ts", import.meta.url),
      );
      const child = Bun.spawn(
        [process.execPath, worker, f.root, f.device, f.home, id],
        {
          ipc(message: unknown) {
            if (message === "claim observed") ready.resolve();
            else result.resolve(message);
          },
          windowsHide: true,
        },
      );
      const exited = child.exited.then(() => {
        throw new Error("Claim worker exited before replying");
      });
      try {
        await Promise.race([ready.promise, exited]);
        const winner = owner.put(
          posting,
          fingerprint,
          {
            ...claim,
            revision: 2,
            status: "pending",
          },
          actor,
          { expectRevision: initial.revision },
        );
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
        const active = (pid: number, machine: string) => {
          const current = owner.get(posting, fingerprint)!;
          owner.put(
            posting,
            fingerprint,
            { ...claim, status: "pending", pid, machine },
            actor,
            { expectRevision: current.revision },
          );
          return openReportJournal(owner, fingerprint).active;
        };
        expect(active(process.pid, lockHostIdentity())).toBe(true);
        expect(active(child.pid, "unknown")).toBe(true);
        expect(active(child.pid, lockHostIdentity())).toBe(false);
      } finally {
        if (child.exitCode === null) child.kill();
        await child.exited;
      }
    });
  });
}, 30_000);
