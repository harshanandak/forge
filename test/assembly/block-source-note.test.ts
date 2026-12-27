import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkBlockSource } from "../../src/assembly/block-source-note.ts";
import { LocalState } from "../../src/assembly/state.ts";
import type { CapturedBlock } from "../../src/core/catalog/index.ts";
import type { BlockSource } from "../../src/generated/types.ts";

setDefaultTimeout(30_000);

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0))
    rmSync(folder, { recursive: true, force: true });
});

const actor = { kind: "human", id: "test" } as const;
const block = (requires: readonly string[], context = "project") =>
  ({
    digest: `sha256:${"a".repeat(64)}`,
    shipped: false,
    manifest: {
      id: "acme/notes",
      requires: requires.map((name) => ({ slot: "s", interface: name })),
      operations: { "notes.save": { context, effects: [] } },
    },
  }) as unknown as CapturedBlock;

test("the shared check refuses a swapped artifact store block before it opens a writer", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-source-check-"));
  folders.push(root);
  for (const name of ["notes-a", "notes-b"])
    mkdirSync(join(root, "node_modules", name), { recursive: true });
  mkdirSync(join(root, ".forge"));
  writeFileSync(
    join(root, ".forge", "project.json"),
    '{"schema":1,"id":"11111111-1111-4111-8111-111111111111"}',
  );
  const trust = LocalState.deviceTrust(join(root, "device"));
  const artifacts = block(["forge.artifact-store@1"]);
  let opened = 0;
  const check = async (source: BlockSource, write: boolean) =>
    checkBlockSource({
      block: artifacts,
      source,
      scope: "project",
      context: { root, manifestRoot: root },
      reader: await trust.open(false),
      claim: write
        ? {
            actor,
            open: () => {
              opened++;
              return trust.acquire(true);
            },
          }
        : undefined,
    });
  try {
    await check({ package: "notes-a" }, true);
    await check({ package: "notes-a" }, true);
    expect(opened).toBe(1);
    for (const write of [false, true])
      expect(
        await check({ package: "notes-b" }, write).catch(String),
      ).toContain("BLOCK_SOURCE_CHANGED");
    await check({ builtin: "forge/memory" }, true);
    expect(opened).toBe(1);
  } finally {
    await trust.close();
  }
});
