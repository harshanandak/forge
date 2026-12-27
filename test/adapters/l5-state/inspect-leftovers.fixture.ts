import { writeSync } from "node:fs";
import { basename, dirname } from "node:path";
import { createSqliteStore } from "../../../src/adapters/store-sqlite/index.ts";

const [storeDir, storePath] = process.argv.slice(2);
if (!storeDir || !storePath) throw new Error("missing fixture arguments");

let parked = false;
await createSqliteStore(storeDir, {
  security: {
    directory() {},
    file(file) {
      const folder = dirname(file);
      if (parked || !basename(folder).startsWith(".forge-inspect-")) return;
      parked = true;
      writeSync(1, `${folder}\n`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    },
  },
}).open({
  path: storePath,
  readOnly: false,
  verifyExisting() {},
});
