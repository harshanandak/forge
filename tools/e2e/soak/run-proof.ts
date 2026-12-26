import { resolve } from "node:path";
import { runIsolationProof, runOfflineDivergenceCase } from "./cases-local.ts";

const soakBase = process.argv[2];
if (!soakBase) {
  process.stderr.write("Usage: run-proof.ts <soakBase>\n");
  process.exit(2);
}
const mainBin = resolve("dist/bin/forge.js");
const proof = runIsolationProof(soakBase, mainBin);
const offline = proof.pass ? runOfflineDivergenceCase(soakBase, mainBin) : null;
process.stdout.write(`${JSON.stringify({ proof, offline }, null, 2)}\n`);
if (!proof.pass || !offline?.pass) process.exit(1);
