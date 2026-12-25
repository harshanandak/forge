import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { createSqliteStore } from "../../src/adapters/store-sqlite/index.ts";
import { StateOwner } from "../../src/core/state/index.ts";

const [path, arm, mode, count] = process.argv.slice(2) as [
  string,
  string,
  string,
  string,
];
Reflect.set(globalThis, "arm", arm);
const opened = await createSqliteStore(dirname(path)).open({
  path,
  readOnly: false,
});
if (!opened.ok) throw new Error(opened.unavailable.reason);
const owner = new StateOwner(opened.handle.value, { now: () => 1000 });
owner.initialize();
const readSet = Array.from({ length: Number(count) }, (_, n) => ({
  key: `row/${n}`,
  expectRevision: mode === "conflict" && n === 0 ? 2 : 1,
}));
const actor = { kind: "agent" as const, id: "bench" };
const peak = () =>
  Number(/VmHWM:\s+(\d+)/.exec(readFileSync("/proc/self/status", "utf8"))![1]);
const before = peak();
const start = performance.now();
let outcome = "written";
try {
  owner.put(
    "io.bench/rows",
    `target/${arm}/${process.pid}/${Date.now()}`,
    {},
    actor,
    {
      expectRevision: 0,
      readSet,
    },
  );
} catch {
  outcome = "refused";
}
const ms = performance.now() - start;
console.log(JSON.stringify({ outcome, ms, before, after: peak() }));
await opened.handle.close();
