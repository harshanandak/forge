import { expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { blockProject, writeBlock } from "../fixtures/block-project.ts";

setDefaultTimeout(30_000);

const project = (name: string, version: string) => `# team config
schemaVersion: forge.config/1
blocks:
  ${name}:
    source: { package: "@vendor/notes", version: ${version} } # agreed
`;
async function installed(document: string) {
  const p = await blockProject(document);
  const folder = join(p.root, "node_modules/@vendor/notes");
  writeBlock(folder, { "notes.save": ["notes:write"] });
  writeFileSync(
    join(folder, "package.json"),
    JSON.stringify({ name: "@vendor/notes", version: "1.2.3" }),
  );
  return p;
}

for (const name of ["notes", "minutes"])
  test(`adding a package again keeps the version pinned for ${name}`, async () => {
    const document = project(name, "1.2.3");
    await using p = await installed(document);
    p.ok(await p.call("block.add", { path: "@vendor/notes" }));
    expect(p.read()).toBe(document);
  });

test("adding a package again does not replace a pin the installed version breaks", async () => {
  const document = project("notes", "1.2.4");
  await using p = await installed(document);
  const added = await p.call("block.add", { path: "@vendor/notes" });
  expect(added).toMatchObject({ ok: false });
  expect(JSON.stringify(added)).toContain("1.2.4");
  expect(p.read()).toBe(document);
});
