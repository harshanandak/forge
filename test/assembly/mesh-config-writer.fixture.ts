import { parentPort, workerData } from "node:worker_threads";
import {
  readMeshNodeConfig,
  writeMeshNodeConfig,
} from "../../src/assembly/mesh-config.ts";

const { root, count } = workerData as { root: string; count: number };
const settings = readMeshNodeConfig(root);
const pause = new Int32Array(new SharedArrayBuffer(4));
for (let written = 0; written < count; written++) {
  writeMeshNodeConfig(root, settings);
  Atomics.wait(pause, 0, 0, 3);
}
parentPort!.postMessage("done");
