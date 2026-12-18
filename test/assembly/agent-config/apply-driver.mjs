import { readFileSync } from "node:fs";
const payload = JSON.parse(process.argv[2] ?? "");
const repo = new URL("../../../", import.meta.url);
const readJson = (path) =>
  JSON.parse(readFileSync(new URL(path, repo), "utf8"));
const { foreground } = await import(
  new URL("dist/src/assembly/agent-config/commands.js", repo).href
);
const manifest = readJson("src/blocks/agent-config/forge.block.json");
const inputSchema = readJson(
  "src/blocks/agent-config/schemas/apply-input.json",
);
let prompts = 0;
const approval = () =>
  new Promise((resolve) => {
    prompts += 1;
    if (process.send) process.send({ type: "approval" });
    if (!payload.holdApproval) {
      resolve({});
      return;
    }
    process.once("message", () => resolve({}));
  });
const request = {
  schemaVersion: "forge.invocation/1",
  requestId: "req-setup.apply",
  op: "setup.apply",
  input: payload.input,
  caller: "human",
  context: {
    actor: { kind: "human", id: "owner" },
    device: { id: payload.deviceRoot },
  },
};
const target = {
  op: "setup.apply",
  admitted: true,
  declaration: manifest.operations["setup.apply"],
  docs: { title: "setup.apply", summary: "Run setup.apply" },
  inputSchema,
};
try {
  const envelope = await foreground.get("setup.apply")(request, target, {
    root: payload.root,
    stateRoot: payload.root,
    manifestRoot: payload.root,
    deviceRoot: payload.deviceRoot,
    attendedApproval: approval,
  });
  process.stdout.write(JSON.stringify({ envelope, prompts }));
} catch (error) {
  if (typeof error === "object" && error !== null && "error" in error) {
    process.stdout.write(
      JSON.stringify({
        envelope: {
          ok: false,
          op: "setup.apply",
          status: "FAIL",
          error: error.error,
          warnings: [],
        },
        prompts,
      }),
    );
  } else {
    throw error;
  }
}
