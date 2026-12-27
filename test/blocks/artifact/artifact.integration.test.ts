import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { blockCapture } from "../../../src/assembly/capture.ts";
import { firstPartyBlocks } from "../../../src/assembly/first-party.ts";
import { createAssembly, localContext } from "../../../src/assembly/index.ts";
import manifest from "../../../src/blocks/artifact/forge.block.json" with { type: "json" };
import { mcpToolName } from "../../../src/contract/naming.ts";
import type { ResultEnvelope } from "../../../src/generated/types.ts";
import { createMcpHandlers } from "../../../src/surface/mcp.ts";
import { workspace } from "./fixture.ts";

setDefaultTimeout(60_000);

let space: ReturnType<typeof workspace>;
beforeEach(() => {
  space = workspace();
  writeFileSync(
    join(space.root, ".forge/config.yaml"),
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: { artifact: { source: { builtin: "forge/artifact" } } },
    }),
  );
});
afterEach(() => space.close());

function forge(...args: string[]): ResultEnvelope {
  const child = spawnSync(
    "node",
    [resolve("dist/bin/forge.js"), "artifact", ...args, "--json"],
    {
      cwd: space.root,
      encoding: "utf8",
      windowsHide: true,
      timeout: 20_000,
      env: {
        ...process.env,
        FORGE_DEVICE_ROOT: space.deviceRoot,
        FORGE_HOME: join(space.base, "home"),
        FORGE_DAEMON: "0",
      },
    },
  );
  expect(child.error).toBeUndefined();
  return JSON.parse(child.stdout) as ResultEnvelope;
}

function result(reply: ResultEnvelope) {
  if (!reply.ok) throw new Error(JSON.stringify(reply.error));
  return reply.result as Record<string, unknown>;
}

test.skipIf(process.platform === "win32")(
  "the real CLI stores a file once",
  () => {
    const content = randomBytes(70_000);
    space.file("main/shot.png", content);
    const saved = result(forge("put", "shot.png"));
    expect(saved).toMatchObject({ name: "shot.png", size: content.length });
    expect(result(forge("put", "shot.png"))).toMatchObject({
      id: saved.id,
      created: false,
    });
  },
);

test("MCP and direct catalog callers neither see nor run the commands", async () => {
  const source = fileURLToPath(firstPartyBlocks["forge/artifact"]!);
  const built = resolve("dist/src/blocks/artifact") + "/";
  const open = blockCapture.open.bind(blockCapture);
  const capture = spyOn(blockCapture, "open").mockImplementation((path) =>
    open(path === source ? built : path),
  );
  const assembly = await createAssembly({
    root: space.root,
    deviceRoot: space.deviceRoot,
    providers: { env: {} },
  });
  try {
    const context = localContext(assembly, { kind: "agent", id: "test" });
    const input = { file: space.file("a.txt", "text") };
    const operations = Object.keys(manifest.operations);
    const known = assembly.catalog.list().map(({ op }) => op);
    expect(operations.filter((op) => !known.includes(op))).toEqual([]);
    for (const exposure of [{}, { expose: operations }]) {
      const mcp = createMcpHandlers(assembly.mcpCatalog, exposure, { context });
      expect(
        mcp.listTools().filter(({ name }) => name.startsWith("artifact")),
      ).toEqual([]);
      for (const op of operations) {
        expect((await mcp.callTool(mcpToolName(op)!, input))?.ok ?? false).toBe(
          false,
        );
        expect(await mcp.callTool("catalog_call", { op, input })).toMatchObject(
          { ok: false, error: { code: "UNAVAILABLE" } },
        );
      }
    }
    for (const op of operations)
      for (const caller of ["agent", "human"] as const)
        for (const catalog of [assembly.catalog, assembly.mcpCatalog])
          expect(
            await catalog.invoke({
              schemaVersion: "forge.invocation/1",
              requestId: randomUUID(),
              op,
              input,
              caller,
              context,
            }),
          ).toMatchObject({ ok: false });
    expect(existsSync(join(space.deviceRoot, "artifacts"))).toBe(false);
  } finally {
    capture.mockRestore();
    await assembly.close();
  }
});
