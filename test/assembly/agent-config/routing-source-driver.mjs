import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createAssembly,
  localContext,
} from "../../../dist/src/assembly/index.js";
import { firstPartyBlocks } from "../../../dist/src/assembly/first-party.js";
import { captureOutsideBlock } from "../../../dist/src/assembly/capture.js";
import { LocalState } from "../../../dist/src/assembly/state.js";

const { root, deviceRoot, home, replacement } = JSON.parse(process.argv[2]);
const folder = join(root, "recorder");
mkdirSync(folder, { recursive: true });
const json = (path, value) =>
  writeFileSync(join(folder, path), JSON.stringify(value));
const id = replacement ? "example.org/routing" : "forge/routing";
json("forge.block.json", {
  schemaVersion: "forge.block/1",
  id,
  version: "1.0.0",
  authorAbi: "forge.author/v2",
  profile: "trusted-action/v2",
  entry: "index.cjs",
  docs: "docs.json",
  requires: [{ slot: "routing", interface: "forge.routing-source@1" }],
  operations: {
    "routing.record": {
      input: "any.json",
      output: "any.json",
      context: "project",
      timeoutMs: 10000,
      effects: ["files:read"],
      idempotent: true,
      callers: ["human"],
      stability: "stable",
    },
  },
});
json("any.json", { type: "object" });
json("docs.json", {
  operations: {
    "routing.record": {
      title: "Record routing",
      summary: "Record verified input.",
    },
  },
});
writeFileSync(
  join(folder, "index.cjs"),
  'module.exports={"routing.record":async ({services})=>({raw:JSON.stringify(await services.routing.read("other"))})};',
);
const source = replacement ? { path: "./recorder" } : { builtin: id };
if (replacement) {
  mkdirSync(deviceRoot, { recursive: true });
  const { digest } = captureOutsideBlock(root, source);
  const state = new LocalState(join(deviceRoot, "trust.sqlite"));
  try {
    const db = await state.open(true);
    db.put(
      "forge/core-trust",
      digest,
      { admitted: true, effects: ["files:read"] },
      { kind: "human", id: "test" },
      { expectRevision: 0 },
    );
  } finally {
    await state.close();
  }
} else firstPartyBlocks[id] = pathToFileURL(folder + "/");
const config = join(root, ".forge/config.yaml");
const original = readFileSync(config);
writeFileSync(
  config,
  JSON.stringify({
    schemaVersion: "forge.config/1",
    blocks: { routing: { source, enabled: true } },
  }),
);
const assembly = await createAssembly({
  root,
  deviceRoot,
  providers: { env: { HOME: home, USERPROFILE: home } },
});
try {
  const reply = await assembly.catalog.invoke({
    schemaVersion: "forge.invocation/1",
    requestId: crypto.randomUUID(),
    op: "routing.record",
    input: {},
    caller: "human",
    context: localContext(assembly, { kind: "human", id: "test" }),
  });
  if (!reply.ok && !replacement) throw new Error(JSON.stringify(reply));
  process.stdout.write(
    reply.ok ? reply.result.raw : JSON.stringify(reply.error),
  );
} finally {
  writeFileSync(config, original);
  await assembly.close();
}
