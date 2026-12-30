import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
const [bin, supplied] = process.argv.slice(2);
const load = (name) =>
  import(pathToFileURL(resolve(bin, "../../src/assembly", name + ".js")).href);
const { createAssembly, localContext } = await load("index");
const root = process.cwd();
const deviceRoot = process.env.FORGE_DEVICE_ROOT;
const assembly = await createAssembly({
  root,
  deviceRoot,
  terminal: {
    tty: () => ({ stdin: true, stderr: true }),
    confirm: async (op, ask) =>
      op !== "config.grant" || ask.includes("routing settings and quota state"),
  },
});
async function invoke(op, input = {}) {
  const reply = await assembly.catalog.invoke({
    schemaVersion: "forge.invocation/1",
    requestId: crypto.randomUUID(),
    op,
    input,
    caller: "human",
    context: localContext(assembly, { kind: "human", id: "test" }),
  });
  if (!reply.ok) throw Error(JSON.stringify(reply));
}
try {
  const digest =
    supplied ||
    (await load("capture")).captureOutsideBlock(root, { path: "./router" })
      .digest;
  if (!supplied) await invoke("block.admit", { digest });
  await invoke("config.grant", { digest, effects: ["files:read"] });
  if (supplied) {
    const { foreground } = await load("agent-config/commands");
    const { readFileSync } = await import("node:fs");
    const read = (name) =>
      JSON.parse(
        readFileSync(
          resolve(bin, "../../src/blocks/agent-config", name),
          "utf8",
        ),
      );
    for (const op of ["setup.init", "setup.trust", "setup.apply"]) {
      const declaration = read("forge.block.json").operations[op];
      const reply = await foreground.get(op)(
        {
          schemaVersion: "forge.invocation/1",
          requestId: crypto.randomUUID(),
          op,
          input: {},
          caller: "human",
          context: localContext(assembly, { kind: "human", id: "test" }),
        },
        {
          op,
          declaration,
          admitted: true,
          inputSchema: read(declaration.input),
        },
        {
          root,
          stateRoot: root,
          manifestRoot: root,
          deviceRoot,
          attendedApproval: async () => ({}),
        },
      );
      if (!reply.ok) throw Error(JSON.stringify(reply));
    }
  }
} finally {
  await assembly.close();
}
