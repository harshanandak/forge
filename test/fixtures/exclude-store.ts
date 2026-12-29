import { createProcessPort } from "../../src/adapters/process/index.ts";
import { excludeStore } from "../../src/assembly/store-exclude.ts";

const port = createProcessPort({
  supervision: {
    cleanupTimeoutMs: 2_000,
    pollIntervalMs: 20,
    drainTimeoutMs: 1_000,
    maxConcurrent: 1,
  },
});
const warning = await excludeStore(process.argv[2]!, port, process.env);
console.log(warning?.code ?? "none");
