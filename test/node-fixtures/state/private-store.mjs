import { existsSync, mkdirSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import { LocalState } from "../../../src/assembly/state.ts";
import { createSqliteStore } from "../../../src/adapters/store-sqlite/index.ts";
import { openAuthorityLock } from "../../../src/adapters/store-sqlite/authority-lock.ts";

const root = process.cwd();
const path = join(root, ".forge", "state.sqlite");
const mode = process.argv[2];
const store = createSqliteStore(root);
const crash = {
  async open(options) {
    const result = await store.open(options);
    if (result.ok) process.kill(process.pid, "SIGKILL");
    return result;
  },
};
const pause = {
  platform: "linux",
  statSync,
  mkdirSync,
  closeSync() {},
  openSync: () => 0,
  fsyncSync() {
    if (!existsSync(path) || statSync(path).nlink !== 2) return;
    if (mode === "kill-linked") process.kill(process.pid, "SIGKILL");
    writeSync(1, "linked\n");
    const deadline = Date.now() + 10000;
    const signal = new Int32Array(new SharedArrayBuffer(4));
    while (!existsSync("release")) {
      if (Date.now() > deadline)
        throw new Error("publisher was never released");
      Atomics.wait(signal, 0, 0, 5);
    }
  },
};
const state = new LocalState(
  path,
  mode === "kill" ? crash : undefined,
  mode === "pause" || mode === "kill-linked" ? pause : undefined,
  undefined,
  root,
  undefined,
  undefined,
  () => openAuthorityLock(root),
);
try {
  if (mode === "kill-linked") {
    await state.create(async (staged) => {
      const owner = await staged.open(true);
      owner.put(
        "forge/test",
        "saved",
        true,
        { kind: "human", id: "test" },
        { expectRevision: 0 },
      );
    });
  } else {
    const owner = await state.open(true);
    owner.put(
      "forge/test",
      mode,
      true,
      { kind: "human", id: "test" },
      { expectRevision: 0 },
    );
  }
} finally {
  await state.close();
}
