import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssembly, localContext } from "../../src/assembly/index.ts";
import type { ResultEnvelope } from "../../src/generated/types.ts";
import { relay } from "../fixtures/owner-approval.ts";

const ID = "example.org/notes";
const PROJECT = "11111111-1111-4111-8111-111111111111";
const HANDLER =
  'module.exports = { "notes.save": ({ input, services }) => { services.state.put(input.key, input.text, { expectRevision: 0 }); return {}; } };\n';

function writeBlock(root: string): void {
  const target = join(root, "notes");
  mkdirSync(target, { recursive: true });
  const json = (name: string, value: unknown) =>
    writeFileSync(join(target, name), JSON.stringify(value));
  json("forge.block.json", {
    schemaVersion: "forge.block/1",
    id: ID,
    version: "1.0.0",
    authorAbi: "forge.author/v2",
    profile: "trusted-action/v2",
    entry: "index.cjs",
    docs: "docs.json",
    requires: [{ slot: "state", interface: "forge.state@1" }],
    distribution: {
      schemaVersion: "forge.distribution/1",
      manifest: { publish: true },
      state: {
        scope: "project",
        protection: "standard",
        schema: "schema.json",
      },
    },
    operations: {
      "notes.save": {
        input: "schema.json",
        output: "schema.json",
        context: "project",
        timeoutMs: 5000,
        effects: ["notes:write"],
        idempotent: true,
        callers: ["human", "agent"],
        stability: "stable",
      },
    },
  });
  json("schema.json", { type: "object" });
  json("docs.json", {
    operations: { "notes.save": { title: "Save", summary: "Save a note." } },
  });
  writeFileSync(join(target, "index.cjs"), HANDLER);
}

function identify(root: string): void {
  writeFileSync(
    join(root, ".forge/project.json"),
    JSON.stringify({ schema: 1, id: PROJECT }),
  );
}

function done(reply: ResultEnvelope) {
  if (!reply.ok) throw new Error(JSON.stringify(reply));
  return reply;
}

async function open(sandbox: string) {
  const root = join(sandbox, "one");
  const deviceRoot = join(sandbox, "device");
  mkdirSync(join(root, ".forge"), { recursive: true });
  writeBlock(root);
  identify(root);
  writeFileSync(
    join(root, ".forge/config.yaml"),
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: { notes: { source: { path: "./notes" } } },
    }),
  );
  const providers = { env: {} };
  const assembly = await createAssembly({ root, deviceRoot, providers });
  let sequence = 0;
  const call = (op: string, input: unknown = {}) =>
    assembly.catalog.invoke({
      schemaVersion: "forge.invocation/1",
      requestId: `one-${++sequence}`,
      op,
      input,
      caller: "human",
      context: localContext(assembly, { kind: "human", id: "test" }),
    });
  return {
    root,
    call,
    close: () => assembly.close(),
    async prepare() {
      const { digest } = done(await call("block.check", { path: "./notes" }))
        .result as { digest: string };
      done(await relay(call, "block.admit", { digest }));
      const effects = ["notes:write"];
      done(await relay(call, "config.grant", { digest, effects }));
      done(await call("notes.save", { key: "a", text: "private words" }));
      done(await call("notes.save", { key: "b", text: "more" }));
    },
    async block() {
      const { result } = done(await call("block.reconcile"));
      return (result as { blocks: Record<string, unknown>[] }).blocks[0]!;
    },
  };
}

async function inSandbox(run: (sandbox: string) => Promise<void>) {
  const sandbox = mkdtempSync(join(tmpdir(), "forge-block-reconcile-"));
  try {
    await run(sandbox);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

test("block.reconcile refuses a damaged project file and recovers once it is restored", async () => {
  await inSandbox(async (sandbox) => {
    const f = await open(sandbox);
    try {
      await f.prepare();
      const before = await f.block();
      expect(before).toMatchObject({ blockId: ID, status: "ready" });

      writeFileSync(join(f.root, ".forge/project.json"), "damaged");
      const unreadable = await f.call("block.reconcile");
      expect(unreadable).toMatchObject({
        ok: false,
        error: {
          code: "INPUT_INVALID",
          message: ".forge/project.json is not valid JSON",
        },
      });

      identify(f.root);
      expect(await f.block()).toEqual(before);
    } finally {
      await f.close();
    }
  });
}, 30_000);
