import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalState } from "../../../src/assembly/state.ts";
import { done, openHarness } from "./lib.ts";

async function withConversion(
  folder: string,
  verify: (
    snapshot: { path: string; store: string; restore: string },
    before: unknown,
  ) => void,
) {
  const deviceRoot = mkdtempSync(join(tmpdir(), folder));
  const h = await openHarness(["memory"], {}, { deviceRoot });
  const seed = LocalState.deviceRecords(deviceRoot);
  try {
    const owner = (await seed.open(true))!;
    const actor = { kind: "agent" as const, id: "fixture" };
    const base = {
      text: "first",
      tags: [],
      links: [],
      previous: [],
      scope: "general",
    };
    owner.put(
      "forge/memory",
      "note/000000001",
      {
        ...base,
        proposal: { ...base, text: "pending", at: "2026-10-18T00:00:00Z" },
      },
      actor,
      { expectRevision: 0 },
    );
    owner.put("forge/memory", "meta/note-counter", { last: 1 }, actor, {
      expectRevision: 0,
    });
    const before = owner.get("forge/memory", "note/000000001")?.value;
    await seed.close();
    const result = done(await h.call("memory.convert", {})) as {
      snapshot: Parameters<typeof verify>[0];
    };
    verify(result.snapshot, before);
  } finally {
    await seed.close();
    await h.close();
    rmSync(deviceRoot, { recursive: true, force: true });
  }
}

test("the returned command restores waiting notes over later WAL writes only from a valid backup", async () => {
  await withConversion(
    "Forge owner's device ",
    ({ path, store, restore }, before) => {
      const db = new Database(store);
      try {
        const notes = () =>
          db
            .query(
              "SELECT json_extract(body,'$.value') AS value FROM state_records WHERE namespace='forge/memory' AND key LIKE 'note/%' ORDER BY key",
            )
            .all()
            .map(
              (row) => JSON.parse((row as { value: string }).value) as unknown,
            );
        expect(db.query("PRAGMA journal_mode=WAL").get()).toEqual({
          journal_mode: "wal",
        });
        expect(notes()).toHaveLength(2);
        db.run("CREATE TABLE later AS SELECT 1 AS n");
        expect(statSync(store + "-wal").size).toBeGreaterThan(0);
        const converted = notes();
        const run = () =>
          spawnSync(
            "node",
            [
              "-e",
              "require('node:child_process').execSync(process.env.RESTORE,{stdio:'inherit'})",
            ],
            {
              env: { ...process.env, RESTORE: restore },
              encoding: "utf8",
              timeout: 10000,
            },
          );
        const bytes = readFileSync(path);
        rmSync(path);
        for (const damage of [undefined, "", "damaged"]) {
          if (damage !== undefined) writeFileSync(path, damage);
          const failed = run();
          expect(failed.status).toBeGreaterThan(0);
          expect(failed.stderr).toBeTruthy();
          expect(notes()).toEqual(converted);
          expect(db.query("SELECT n FROM later").get()).toEqual({ n: 1 });
        }
        writeFileSync(path, bytes);
        const restored = run();
        expect(restored.status, restored.stderr).toBe(0);
        expect(restored.stdout).toContain("Restored");
        expect(notes()).toEqual([before]);
        expect(db.query("PRAGMA integrity_check").get()).toEqual({
          integrity_check: "ok",
        });
      } finally {
        db.close();
      }
    },
  );
}, 30000);

test("shell-sensitive paths return instructions and both paths", async () => {
  await withConversion("device $HOME", ({ path, store, restore }) => {
    expect(path).toContain("$HOME");
    expect(store).toContain("$HOME");
    expect(restore).toContain("snapshot.path to snapshot.store");
    expect(restore).not.toContain("node -e");
  });
}, 30000);
