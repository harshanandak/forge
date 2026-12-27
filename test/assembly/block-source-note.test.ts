import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { entryKind } from "../../src/adapters/fs/index.ts";
import {
  checkBlockSource,
  storedScopes,
} from "../../src/assembly/block-source-note.ts";
import { LocalState } from "../../src/assembly/state.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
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

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "forge-source-check-"));
  folders.push(root);
  for (const name of ["notes-a", "notes-b"])
    mkdirSync(join(root, "node_modules", name), { recursive: true });
  mkdirSync(join(root, ".forge"));
  writeFileSync(
    join(root, ".forge", "project.json"),
    '{"schema":1,"id":"11111111-1111-4111-8111-111111111111"}',
  );
  const deviceRoot = join(root, "device");
  const artifacts = block(["forge.artifact-store@1"]);
  const trust = LocalState.deviceTrust(deviceRoot);
  const writer = LocalState.deviceTrust(deviceRoot);
  const use = {
    block: artifacts,
    scope: storedScopes(artifacts)[0]!,
    context: { root, manifestRoot: root },
  };
  const failure = new ForgeFailure({
    code: "UNAVAILABLE",
    message: "The trust store appeared during this read",
    retry: "safe",
  });
  const refreshReader = () => {
    const reader = trust.currentReader;
    if (reader) return reader;
    if (entryKind(deviceRoot, "trust.sqlite") !== "missing") throw failure;
    return "absent" as const;
  };
  const claim = async () =>
    checkBlockSource({
      ...use,
      source: { package: "notes-a" },
      reader: await writer.open(false),
      refreshReader,
      claim: { actor, open: () => writer.acquire(true) },
    });
  return {
    deviceRoot,
    trust,
    writer,
    claim,
    use: { ...use, refreshReader },
    failure,
    close: async () => {
      await Promise.all([trust.close(), writer.close()]);
    },
  };
}

test("a deferred read sees the first package claim after the trust store appears", async () => {
  const { deviceRoot, trust, writer, use, claim, close } = fixture();
  try {
    const reader = await trust.open(false);
    expect(reader).toBeUndefined();
    const read = (name: string) =>
      checkBlockSource({
        ...use,
        source: { package: name },
        reader,
      });
    const other = await read("notes-b");
    const same = await read("notes-a");
    expect(other!()).toBeUndefined();
    expect(existsSync(deviceRoot)).toBe(false);
    await writer.open(true);
    expect(await trust.open(false)).toBeDefined();
    expect(other!()).toBeUndefined();
    await claim();
    expect(other).toThrow("BLOCK_SOURCE_CHANGED");
    expect(same!()).toBeUndefined();
  } finally {
    await close();
  }
});

test("a deferred read propagates failure to obtain a current trust reader", async () => {
  const { trust, use, claim, failure, close } = fixture();
  try {
    const recheck = await checkBlockSource({
      ...use,
      source: { package: "notes-b" },
      reader: await trust.open(false),
    });
    expect(recheck!()).toBeUndefined();
    await claim();
    expect(trust.currentReader).toBeUndefined();
    expect(recheck).toThrow(failure);
    await trust.open(false);
    expect(recheck).toThrow("BLOCK_SOURCE_CHANGED");
  } finally {
    await close();
  }
});

test("the shared check refuses a swapped artifact store block before it opens a writer", async () => {
  const { trust, use, close } = fixture();
  let opened = 0;
  const check = async (source: BlockSource, write: boolean, project?: string) =>
    checkBlockSource({
      project,
      ...use,
      source,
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
    expect(
      await check({ package: "notes-a" }, true, "another").catch(String),
    ).toContain("INPUT_CONFLICT");
    await trust.open(true);
    const unclaimed = await check({ package: "notes-b" }, false);
    unclaimed!();
    await check({ package: "notes-a" }, true);
    expect(unclaimed).toThrow("notes-a");
    expect(await check({ package: "notes-a" }, false)).toBeUndefined();
    await check({ package: "notes-a" }, true);
    expect(opened).toBe(1);
    for (const write of [false, true])
      expect(
        await check({ package: "notes-b" }, write).catch(String),
      ).toContain("BLOCK_SOURCE_CHANGED");
    await check({ builtin: "forge/memory" }, true);
    expect(opened).toBe(1);
  } finally {
    await close();
  }
});

test("approval looks at every kind of storage filed under a block's id", () => {
  const scopes = (requires: string[], context?: string) =>
    storedScopes(block(requires, context));
  for (const name of [
    "forge.state@1",
    "forge.state@2",
    "forge.project-state@1",
    "forge.device-project-state@1",
    "forge.artifact-store@1",
  ])
    expect(scopes([name])).toEqual(["project"]);
  expect(scopes(["forge.state@1"], "leased")).toEqual(["project"]);
  expect(scopes(["forge.state@1"], "device")).toEqual(["device"]);
  expect(scopes(["forge.state@1", "forge.project-state@1"], "device")).toEqual([
    "project",
    "device",
  ]);
  expect(scopes(["forge.process@1"])).toEqual([]);
});
