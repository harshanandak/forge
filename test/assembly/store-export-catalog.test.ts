import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { firstPartyBlocks } from "../../src/assembly/first-party.ts";
import { createAssembly, type Assembly } from "../../src/assembly/index.ts";
import { LocalState } from "../../src/assembly/state.ts";
import { discoveryOperations } from "../../src/surface/discovery.ts";
import { createMcpHandlers } from "../../src/surface/mcp.ts";
import { runCli } from "../../src/surface/cli.ts";
import type {
  AmbientContext,
  ResultEnvelope,
} from "../../src/generated/types.ts";

interface Source {
  sha256: string;
  eventHighWaterMark: number;
  records: number;
  at: string;
}
const readSource = (out: string): Source =>
  JSON.parse(readFileSync(join(out, "source.json"), "utf8")) as Source;

interface Open {
  readonly assembly: Assembly;
  readonly root: string;
  readonly ambient: AmbientContext;
  readonly close: () => Promise<void>;
}
let open: Open | undefined;
afterEach(async () => {
  await open?.close();
  open = undefined;
});

async function openStore(): Promise<Open> {
  const work = mkdtempSync(join(tmpdir(), "forge-store-export-"));
  const root = join(work, "project");
  mkdirSync(join(root, ".forge"), { recursive: true });
  writeFileSync(
    join(root, ".forge", "config.yaml"),
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: {},
    }),
  );
  writeFileSync(
    join(root, ".forge", "project.json"),
    `${JSON.stringify({ schema: 1, id: "0d9f1c5e-3b7a-4c1e-9a52-6f4b8e2d7a10" })}\n`,
  );
  const state = new LocalState(join(root, ".forge", "state.sqlite"));
  const lease = await state.acquire(true);
  lease.value?.put(
    "forge/test",
    "key",
    { saved: true },
    { kind: "agent", id: "seed" },
    { expectRevision: 0, requestId: "seed" },
  );
  await lease.close();
  await state.close();
  const assembly = await createAssembly({
    root,
    deviceRoot: join(work, "device"),
  });
  return {
    assembly,
    root,
    ambient: {
      actor: { kind: "human", id: "tester" },
      project: { id: assembly.root, root: assembly.root },
      device: { id: assembly.deviceRoot },
    },
    close: async () => {
      await assembly.close();
      rmSync(work, { recursive: true, force: true });
    },
  };
}

function call(
  o: Open,
  input: unknown,
  caller: "agent" | "human" = "human",
): Promise<ResultEnvelope> {
  return o.assembly.catalog.invoke({
    schemaVersion: "forge.invocation/1",
    requestId: "store-1",
    op: "store.export",
    input,
    caller,
    context: o.ambient,
  });
}

test("store.export is a core operation declared for a person only, so it is not an MCP tool", async () => {
  expect(Object.keys(firstPartyBlocks)).not.toContain("forge/store");
  open = await openStore();
  const entry = discoveryOperations.find(
    (candidate) => candidate.op === "store.export",
  );
  expect(entry?.blockId).toBe("forge/core");
  expect(entry?.declaredOp).toBe("store.export");
  expect(entry?.admitted).toBe(true);
  expect(entry?.declaration.callers).toEqual(["human"]);
  expect(entry?.declaration.context).toBe("project");
  const tools = createMcpHandlers(open.assembly.catalog, { budget: 100 })
    .listTools()
    .map((tool) => tool.name);
  expect(tools).not.toContain("store_export");
}, 60_000);

test("a person's export writes the backup and source.json for the project store", async () => {
  open = await openStore();
  const out = join(open.root, "backup");
  const envelope = await call(open, { out });
  expect(envelope).toMatchObject({ ok: true });
  const source = readSource(out);
  const info = JSON.parse(
    readFileSync(join(out, "export-info.json"), "utf8"),
  ) as { tables: Record<string, number> };
  expect(source.sha256).toBe(
    createHash("sha256")
      .update(readFileSync(join(out, "backup.sqlite")))
      .digest("hex"),
  );
  expect(source.records).toBeGreaterThanOrEqual(1);
  expect(source.records).toBe(info.tables.state_records as number);
  expect(envelope.ok && envelope.result).toMatchObject({
    sha256: source.sha256,
    records: source.records,
  });
  const again = await call(open, { out });
  expect(again.ok).toBe(false);
}, 60_000);

test("store export runs through the CLI with no store block configured", async () => {
  open = await openStore();
  const config = join(open.root, ".forge", "config.yaml");
  const before = readFileSync(config);
  const out = join(open.root, "operator-backup");
  const response = await runCli(
    open.assembly.catalog,
    ["store", "export", "--out", out],
    { caller: "human", context: open.ambient },
  );
  expect(readFileSync(config)).toEqual(before);
  expect(response.envelope).toMatchObject({ ok: true });
  expect(readSource(out).records).toBe(1);
}, 60_000);

test("an export for another project is refused and writes nothing", async () => {
  open = await openStore();
  const out = join(open.root, "foreign-backup");
  const foreign = join(open.root, "other-project");
  const envelope = await open.assembly.catalog.invoke({
    schemaVersion: "forge.invocation/1",
    requestId: "store-foreign",
    op: "store.export",
    input: { out },
    caller: "human",
    context: {
      ...open.ambient,
      project: { id: foreign, root: foreign },
    },
  });
  expect(envelope).toMatchObject({
    ok: false,
    error: { code: "INPUT_CONFLICT" },
  });
  expect(existsSync(out)).toBe(false);
}, 60_000);

test("an agent caller is refused and writes nothing", async () => {
  open = await openStore();
  const out = join(open.root, "agent-backup");
  const envelope = await call(open, { out }, "agent");
  expect(envelope.ok).toBe(false);
  expect(existsSync(out)).toBe(false);
}, 60_000);
