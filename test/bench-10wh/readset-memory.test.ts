import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSqliteStore } from "../../src/adapters/store-sqlite/index.ts";
import { StateOwner } from "../../src/core/state/index.ts";
import { seedRecord } from "./helper.ts";

setDefaultTimeout(120_000);
const median = (values: number[]) =>
  values.sort((a, b) => a - b)[values.length >> 1]!;

for (const bytes of [400, 16_384])
  test(`read-set peak memory with ${bytes} byte values`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-bench-rss-"));
    const path = join(dir, "state.sqlite");
    const count = 5000;
    try {
      const opened = await createSqliteStore(dir).open({
        path,
        readOnly: false,
      });
      if (!opened.ok) throw new Error(opened.unavailable.reason);
      const db = opened.handle.value;
      new StateOwner(db, { now: () => 1000 }).initialize();
      const actor = { kind: "agent" as const, id: "bench" };
      const at = "2026-12-01T00:00:00.000Z";
      let seq = 1;
      db.transaction(() => {
        for (let n = 0; n < count; n++)
          seq = seedRecord(
            db,
            "io.bench/rows",
            `row/${n}`,
            { text: `${n}`.padEnd(bytes, "x") },
            actor,
            at,
            seq,
          );
      });
      await opened.handle.close();
      for (const mode of ["conflict", "match"])
        for (const baseline of [true, false]) {
          const runs = [];
          for (let n = 0; n < 5; n++) {
            const child = Bun.spawnSync([
              process.execPath,
              join(import.meta.dirname, "readset-memory.child.ts"),
              path,
              `${baseline}`,
              mode,
              `${count}`,
            ]);
            if (child.exitCode !== 0) throw new Error(child.stderr.toString());
            runs.push(
              JSON.parse(child.stdout.toString()) as {
                outcome: string;
                ms: number;
                before: number;
                after: number;
              },
            );
          }
          expect(new Set(runs.map((run) => run.outcome))).toEqual(
            new Set([mode === "conflict" ? "refused" : "written"]),
          );
          console.log(
            "RSS " +
              JSON.stringify({
                bytes,
                mode,
                arm: baseline ? "old" : "new",
                outcomes: runs.map((run) => run.outcome),
                ms: median(runs.map((run) => run.ms)),
                beforeRaw: median(runs.map((run) => run.before)),
                afterRaw: median(runs.map((run) => run.after)),
                growthRaw: median(runs.map((run) => run.after - run.before)),
              }),
          );
        }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
