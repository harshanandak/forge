import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createAssembly, localContext } from "../../src/assembly/index.ts";
import type { ResultEnvelope } from "../../src/generated/types.ts";
import { relay } from "./owner-approval.ts";

export type Operations = Readonly<Record<string, readonly string[]>>;

export function writeBlock(
  folder: string,
  operations: Operations,
  version = "1.0.0",
) {
  mkdirSync(folder, { recursive: true });
  const json = (name: string, value: unknown) =>
    writeFileSync(join(folder, name), JSON.stringify(value));
  const each = (value: (op: string) => unknown) =>
    Object.fromEntries(Object.keys(operations).map((op) => [op, value(op)]));
  json("forge.block.json", {
    schemaVersion: "forge.block/1",
    id: "example.org/notes",
    version,
    authorAbi: "forge.author/v2",
    profile: "trusted-action/v2",
    entry: "index.cjs",
    docs: "docs.json",
    requires: [{ slot: "state", interface: "forge.state@1" }],
    operations: each((op) => ({
      input: "schema.json",
      output: "schema.json",
      context: "device",
      timeoutMs: 5000,
      effects: operations[op],
      idempotent: true,
      callers: ["human", "agent"],
      stability: "stable",
    })),
  });
  json("schema.json", { type: "object" });
  json("docs.json", {
    operations: each(() => ({ title: "Save", summary: "Save a note." })),
  });
  writeFileSync(
    join(folder, "index.cjs"),
    `const save = ({ input, services }) => { services.state.put(input.key, input.text, { expectRevision: 0 }); return {}; };
module.exports = { ${Object.keys(operations)
      .map((op) => `${JSON.stringify(op)}: save`)
      .join(", ")} };\n`,
  );
}

export async function blockProject(config?: string) {
  const sandbox = mkdtempSync(join(tmpdir(), "forge-block-project-"));
  chmodSync(sandbox, 0o700);
  const root = join(sandbox, "project");
  const file = join(root, ".forge/config.yaml");
  mkdirSync(dirname(file), { recursive: true });
  if (config !== undefined) writeFileSync(file, config);
  const assembly = await createAssembly({
    root,
    deviceRoot: join(sandbox, "device"),
    providers: { env: {} },
  });
  const call = (
    op: string,
    input: unknown = {},
    options: { caller?: "human" | "agent"; dryRun?: boolean } = {},
  ): Promise<ResultEnvelope> =>
    assembly.catalog.invoke({
      schemaVersion: "forge.invocation/1",
      requestId: op,
      op,
      input,
      caller: "human",
      context: localContext(assembly, { kind: "human", id: "test" }),
      ...options,
    });
  const ok = (reply: ResultEnvelope) => {
    if (!reply.ok) throw new Error(JSON.stringify(reply));
    return reply.result as Record<string, unknown>;
  };
  return {
    root,
    file,
    assembly,
    call,
    ok,
    read: () => readFileSync(file, "utf8"),
    owner: async (op: string, input: Record<string, unknown>) =>
      ok(await relay(call, op, input)),
    async [Symbol.asyncDispose]() {
      await assembly.close();
      rmSync(sandbox, { recursive: true, force: true });
    },
  };
}
