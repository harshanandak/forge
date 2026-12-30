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
const notes = replacement.startsWith("notes-");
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
const digest = replacement
  ? captureOutsideBlock(root, source).digest
  : undefined;
if (["legacy", "reports"].includes(replacement)) {
  mkdirSync(deviceRoot, { recursive: true });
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
} else if (!replacement) firstPartyBlocks[id] = pathToFileURL(folder + "/");
const config = join(root, ".forge/config.yaml");
const original = readFileSync(config);
writeFileSync(
  config,
  JSON.stringify({
    schemaVersion: "forge.config/1",
    blocks: {
      ...JSON.parse(original).blocks,
      routing: { source, enabled: true },
    },
  }),
);
const snapshot = join(home, "private-account.json");
writeFileSync(
  snapshot,
  JSON.stringify({
    schemaVersion: "forge.quota-snapshot/1",
    observedAt: new Date().toISOString(),
    pools: { "private-account": { usedPct: 10, windowElapsedPct: 20 } },
  }),
);
let question;
const assembly = await createAssembly({
  root,
  deviceRoot,
  terminal: {
    tty: () => ({ stdin: true, stderr: true }),
    confirm: async (operation, ask) => {
      if (operation === "config.grant") question = ask;
      if (
        operation === "config.grant" &&
        !notes &&
        !ask.includes("routing settings and quota state")
      )
        throw Error(ask);
      return true;
    },
  },
  providers: {
    env: {
      FORGE_QUOTA_SNAPSHOT: snapshot,
      API_TOKEN: "private-token",
      HOME: home,
      USERPROFILE: home,
    },
  },
});
async function run() {
  const invoke = (op, input) =>
    assembly.catalog.invoke({
      schemaVersion: "forge.invocation/1",
      requestId: crypto.randomUUID(),
      op,
      input,
      caller: "human",
      context: localContext(assembly, { kind: "human", id: "test" }),
    });
  if (replacement === "reports") {
    const manifest = join(root, "agent-config.yaml");
    writeFileSync(
      manifest,
      readFileSync(manifest, "utf8") + "  blocks: blocks/list.json\n",
    );
    mkdirSync(join(root, "blocks"));
    writeFileSync(
      join(root, "blocks/list.json"),
      JSON.stringify({
        schemaVersion: "forge.agent-config-blocks/1",
        blocks: [
          {
            id,
            package: "@example/router",
            version: "1.0.0",
            digest,
            effects: [],
          },
        ],
      }),
    );
    const reconcile = await invoke("block.reconcile", {});

    process.stdout.write(
      JSON.stringify({
        digest,
        reconcile: reconcile.result ?? reconcile.error,
      }),
    );
    return;
  }
  if (replacement && replacement !== "legacy" && replacement !== "reuse") {
    const admission = await invoke("block.admit", { digest });
    if (!admission.ok) throw Error(JSON.stringify(admission));
    if (replacement === "agent" || replacement === "notes-agent")
      process.env.CLAUDECODE = "1";
    const grant = await invoke("config.grant", {
      digest,
      effects: notes ? ["project-notes:write"] : ["files:read"],
    });
    if (!grant.ok) {
      if (replacement !== "agent" && replacement !== "notes-agent")
        throw Error(JSON.stringify(grant));
      process.stdout.write(JSON.stringify({ ...grant.error, digest }));
      return;
    }
    if (replacement === "question" || notes) {
      process.stdout.write(JSON.stringify({ question, digest }));
      return;
    }
    if (replacement === "revoked") {
      const revoked = await invoke("block.revoke", {
        digest,
        effects: ["files:read"],
      });
      if (!revoked.ok) throw Error(JSON.stringify(revoked));
    }
    if (replacement === "entry" || replacement === "manifest") {
      const file = join(
        folder,
        replacement === "entry" ? "index.cjs" : "forge.block.json",
      );
      writeFileSync(file, readFileSync(file, "utf8") + " ");
    }
  }
  const reply = await invoke("routing.record", {});
  if (!reply.ok && !replacement) throw new Error(JSON.stringify(reply));
  process.stdout.write(
    reply.ok ? reply.result.raw : JSON.stringify(reply.error),
  );
}
try {
  await run();
} finally {
  if (replacement !== "reports") writeFileSync(config, original);
  await assembly.close();
}
