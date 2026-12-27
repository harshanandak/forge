import { expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { blockProject, writeBlock } from "../fixtures/block-project.ts";

setDefaultTimeout(30_000);

const project = (name: string) => `# team config
schemaVersion: forge.config/1
blocks:
  ${name}:
    source: { package: "@vendor/notes", version: 1.2.3 } # agreed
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
    const document = project(name);
    await using p = await installed(document);
    p.ok(await p.call("block.add", { path: "@vendor/notes" }));
    expect(p.read()).toBe(document);
  });
