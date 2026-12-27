import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  sourceKey,
  verifiedSource,
} from "../../src/assembly/block-source-identity.ts";
import { initProjectManifest } from "../../src/assembly/project-manifest.ts";
import {
  isReservedPublisher,
  nounRefusal,
  reservedPublisherRefusal,
} from "../../src/contract/naming.ts";
import type { BlockSource } from "../../src/generated/types.ts";

setDefaultTimeout(30_000);

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0))
    rmSync(folder, { recursive: true, force: true });
});

function project(): string {
  const work = mkdtempSync(join(tmpdir(), "forge-source-identity-"));
  folders.push(work);
  const root = join(work, "project");
  mkdirSync(join(root, "blocks", "memory"), { recursive: true });
  mkdirSync(join(root, "node_modules", "@acme", "memory"), {
    recursive: true,
  });
  initProjectManifest(root);
  return root;
}
const key = (root: string, source: BlockSource) =>
  sourceKey(verifiedSource(source, { root, manifestRoot: root }));

const folder = { path: "./blocks/memory" };
const packaged = { package: "@acme/memory" };
const builtin = { builtin: "forge/memory" };

for (const id of [
  "forge/memory",
  "forge.tools/x",
  "dev.forge/x",
  "a.b.forge/x",
  "a.forge.b/x",
])
  for (const source of [folder, packaged])
    test(`${id} from ${JSON.stringify(source)} is refused without naming the source`, () => {
      const error = reservedPublisherRefusal(id, source);
      expect(error).toMatchObject({ code: "NAME_RESERVED", retry: "never" });
      const text = `${error?.message} ${error?.repair}`;
      expect(text).toContain(`"${id}"`);
      expect(text).toContain("own publisher");
      expect(text).not.toContain("blocks/memory");
      expect(text).not.toContain("@acme");
    });

test("only the shipped block of the same id may use a reserved publisher", () => {
  expect(reservedPublisherRefusal("forge/memory", builtin)).toBeUndefined();
  expect(reservedPublisherRefusal("forge/work", builtin)?.code).toBe(
    "NAME_RESERVED",
  );
});

test("publishers that only resemble forge stay allowed", () => {
  for (const id of ["forgery/x", "my-forge/x", "dev.my-forge/x"])
    for (const source of [folder, packaged])
      expect(reservedPublisherRefusal(id, source)).toBeUndefined();
});

test("a newly reserved publisher gains no shipped noun", () => {
  expect(isReservedPublisher("a.b.forge")).toBe(true);
  expect(
    nounRefusal("memory", "a.b.forge", { firstPartyNouns: ["memory"] })?.code,
  ).toBe("NAME_RESERVED");
});

test("a source identity survives a project move and holds no path", () => {
  const root = project();
  const sources = [folder, packaged, builtin];
  const before = sources.map((source) => key(root, source));
  const moved = `${root}-moved`;
  renameSync(root, moved);
  expect(sources.map((source) => key(moved, source))).toEqual(before);
  expect(new Set(before).size).toBe(3);
  for (const value of before) {
    expect(value).not.toContain("blocks/memory");
    expect(value).not.toContain("forge-source-identity-");
    expect(value).not.toContain("\\");
  }
});

test("a folder identity is its project, so two projects differ", () => {
  expect(key(project(), folder)).not.toBe(key(project(), folder));
});

test("a source Forge cannot resolve has no identity", () => {
  const root = project();
  for (const source of [
    { package: "not-installed-anywhere" },
    { package: "./blocks/memory" },
    { builtin: "forge/unregistered" },
    { builtin: "constructor" },
  ])
    expect(() => key(root, source)).toThrow();
  rmSync(join(root, ".forge"), { recursive: true });
  expect(() => key(root, folder)).toThrow("no identity yet");
});
