import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSqliteStore } from "../../../src/adapters/store-sqlite/index.ts";
import { withState } from "../../../src/core/state/index.ts";
import { actor, fixture } from "./retention.fixture.ts";

setDefaultTimeout(30_000);

const namespaces = [
  "~builtin/forge-report-v1",
  `~copy/report/${"a".repeat(64)}`,
];
const modes = ["full history", "compacted", "mismatched type"] as const;
const clock = { now: () => 1000 };
const options = { expectRevision: 0, requestId: "seed" };

const cases = namespaces.flatMap((ns) =>
  modes.map((mode) => [ns, mode] as const),
);
test.each(cases)("restore %s with %s", async (namespace, mode) => {
  const source = await fixture();
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "forge-ns-")));
  const store = createSqliteStore(dir);
  const open = async (readOnly: boolean) => {
    const result = await store.open({ path: "state.db", readOnly });
    if (!result.ok) throw new Error(result.unavailable.reason);
    return result.handle;
  };
  try {
    source.owner.initialize();
    const record = source.owner.put(namespace, "row", true, actor, options);
    const type = `${namespace}:record.updated@1`;
    expect(source.owner.events(namespace)[0]?.type).toBe(type);
    if (mode === "compacted") expect(source.owner.compact(8, 0, 0)).toBe(1);
    if (mode === "mismatched type")
      source.db.run("UPDATE state_events SET body=json_set(body,'$.type',?)", [
        type.replace("report", "copied"),
      ]);
    const snapshot = source.owner.export();
    await withState(await open(false), clock, (owner) => {
      owner.initialize();
      if (mode === "mismatched type") {
        expect(() => owner.restore(snapshot)).toThrow(/state_events/);
        expect(owner.get(namespace, "row")).toBeUndefined();
        return;
      }
      owner.restore(snapshot);
      expect(owner.put(namespace, "row", true, actor, options)).toEqual(record);
    });
    if (mode === "mismatched type") return;
    await withState(await open(true), clock, (owner) => {
      expect(owner.get(namespace, "row")).toEqual(record);
      if (mode === "compacted")
        expect(() => owner.events(namespace)).toThrow("CHECKPOINT_REQUIRED");
      else expect(owner.events(namespace)).toEqual(snapshot.events);
    });
  } finally {
    await source.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
