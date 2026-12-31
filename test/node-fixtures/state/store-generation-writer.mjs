import { existsSync, writeFileSync } from "node:fs";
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
    const sleep = new Int32Array(new SharedArrayBuffer(4));
    if (!announced) {
      announced = true;
      const release = join(directory, "release");
      const deadline = performance.now() + 10_000;
      writeFileSync(join(directory, "locked"), "");
      while (!existsSync(release)) {
        if (performance.now() >= deadline) throw new Error("missing release");
        Atomics.wait(sleep, 0, 0, 5);
      }
    }
    Atomics.wait(sleep, 0, 0, 120);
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
