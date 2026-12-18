import { readFileSync } from "node:fs";
const payload = JSON.parse(process.argv[2] ?? "");
const repo = new URL("../../../", import.meta.url);
const readJson = (path) =>
  JSON.parse(readFileSync(new URL(path, repo), "utf8"));
const { foreground } = await import(
  new URL("dist/src/assembly/agent-config/commands.js", repo).href
);
const manifest = readJson("src/blocks/agent-config/forge.block.json");
const inputSchema = readJson(payload.schema);
const request = {
  schemaVersion: "forge.invocation/1",
  requestId: `req-${payload.op}`,
  op: payload.op,
  input: payload.input,
  caller: "human",
  context: {
    actor: { kind: "human", id: "owner" },
    device: { id: payload.deviceRoot },
  },
};
const target = {
  op: payload.op,
  admitted: true,
  declaration: manifest.operations[payload.op],
  docs: { title: payload.op, summary: `Run ${payload.op}` },
  inputSchema,
};
try {
  const envelope = await foreground.get(payload.op)(request, target, {
    root: payload.root,
    stateRoot: payload.root,
    manifestRoot: payload.root,
    deviceRoot: payload.deviceRoot,
    attendedApproval: () =>
      Promise.resolve(payload.approve === false ? undefined : {}),
  });
  process.stdout.write(JSON.stringify({ envelope }));
} catch (error) {
  if (typeof error === "object" && error !== null && "error" in error) {
    process.stdout.write(
      JSON.stringify({
        envelope: {
          ok: false,
          op: payload.op,
          status: "FAIL",
          error: error.error,
          warnings: [],
        },
      }),
    );
  } else {
    throw error;
  }
}
