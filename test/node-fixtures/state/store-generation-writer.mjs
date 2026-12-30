import { join } from "node:path";

const [directory, label] = process.argv.slice(2);
if (!directory || !label || !process.send) throw new Error("writer arguments");

const storeUrl = new URL(
  "../../../src/adapters/store-sqlite/index.ts",
  import.meta.url,
).href;
const stateUrl = new URL("../../../src/core/state/index.ts", import.meta.url)
  .href;
const { createSqliteStore } = await import(storeUrl);
const { StateOwner } = await import(stateUrl);

let running = false;
let announced = false;
const opened = await createSqliteStore(directory, {
  step(name) {
    if (!running || label !== "slow" || name !== "write-locked") return;
    if (!announced) process.send("locked");
    announced = true;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120);
  },
}).open({
  path: join(directory, "state.sqlite"),
  readOnly: false,
});
if (!opened.ok) throw new Error(opened.unavailable.reason);
try {
  process.send("ready");
  await new Promise((resolve, reject) => {
    process.once("message", (message) => {
      if (message === "start") resolve();
      else reject(new Error("unexpected start message"));
    });
  });
  running = true;
  const owner = new StateOwner(opened.handle.value, { now: () => 1000 });
  const actor = { kind: "agent", id: label };
  for (let index = 0; index < 12; index++)
    owner.put("forge/test", `child-${label}-${index}`, index, actor, {
      expectRevision: 0,
    });
  process.send("done");
} finally {
  await opened.handle.close();
}
