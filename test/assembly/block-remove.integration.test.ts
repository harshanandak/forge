import { expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { yamlConfigCodec } from "../../src/adapters/config-yaml/index.ts";
import { nodeConfigFiles } from "../../src/adapters/fs/index.ts";
import { DEFAULT_PARSE_LIMITS } from "../../src/contract/untrusted.ts";
import { createConfig } from "../../src/core/config/index.ts";
import { initProjectManifest } from "../../src/assembly/project-manifest.ts";
import { localCall } from "../../src/assembly/index.ts";
import { createMcpHandlers } from "../../src/surface/mcp.ts";
import { blockProject, writeBlock } from "../fixtures/block-project.ts";

setDefaultTimeout(30_000);

const NOTES = { "notes.save": ["notes:write"] };
const head = `# team config
schemaVersion: forge.config/1
blocks:
  # the ledger
  work:
    source: { builtin: forge/work }
`;
const entry = `  notes:
    source: { path: ./notes }
`;
const tail = `  # receipts
  check:
    source: { builtin: forge/check }
    config: { commands: { probe: git --version } } # keep
`;
const document = head + entry + tail;

test("a dry run shows the change and writes nothing; the real run writes exactly that and keeps comments and order", async () => {
  await using p = await blockProject(document);
  writeBlock(join(p.root, "notes"), NOTES);
  const planned = p.ok(
    await p.call("block.remove", { name: "notes" }, { dryRun: true }),
  );
  expect(planned).toMatchObject({
    dryRun: true,
    operationsKnown: true,
    changes: [{ pointer: "/blocks/notes/source", before: { path: "./notes" } }],
    text: head + tail,
  });
  expect(p.read()).toBe(document);
  const removed = p.ok(
    await p.call(
      "block.remove",
      { name: "notes", expectRevision: planned.previousRevision },
      { caller: "agent" },
    ),
  );
  expect(p.read()).toBe(head + tail);
  expect(removed).toMatchObject({
    dryRun: false,
    revision: planned.revision,
    changes: planned.changes,
  });
  expect(removed).not.toHaveProperty("text");
});

test("removing the only block keeps the config file and its comments", async () => {
  await using p = await blockProject(
    `# team config\nschemaVersion: forge.config/1\nblocks:\n${entry}`,
  );
  p.ok(await p.call("block.remove", { name: "notes" }));
  expect(p.read()).toStartWith("# team config\n");
  expect(p.ok(await p.call("config.show"))).toMatchObject({ instances: [] });
});

test("a config that changed since the dry run, or while the edit takes its lock, is left alone", async () => {
  await using p = await blockProject(document);
  const { previousRevision } = p.ok(
    await p.call("block.remove", { name: "notes", dryRun: true }),
  );
  const edited = `${document}# mine\n`;
  writeFileSync(p.file, edited);
  expect(
    await p.call("block.remove", {
      name: "notes",
      expectRevision: previousRevision,
    }),
  ).toMatchObject({ ok: false, error: { code: "REVISION_CONFLICT" } });
  expect(p.read()).toBe(edited);

  const files = nodeConfigFiles(p.root);
  const racing = createConfig({
    files: {
      ...files,
      createExclusive(path, bytes) {
        writeFileSync(p.file, document);
        return files.createExclusive(path, bytes);
      },
    },
    codec: yamlConfigCodec,
    clock: { now: () => 0 },
    detect: () => [],
  });
  expect(() => racing.removeBlock({ name: "notes" })).toThrow(
    "changed since it was read",
  );
  expect(p.read()).toBe(document);
});

const references: [string, string, string][] = [
  [
    "another block's binding",
    `${document}    bind: { store: notes }\n`,
    "/blocks/check/bind/store",
  ],
  [
    "a check command",
    document.replace("git --version", "npx forge notes save"),
    "/blocks/check/config/commands/probe",
  ],
  [
    "a check command given as words",
    document.replace("git --version", "{ argv: [npx, forge, notes, save] }"),
    "/blocks/check/config/commands/probe/argv",
  ],
  [
    "a workflow step",
    `${document}values: { workflow: { steps: [{ run: notes.save }] } }\n`,
    "/values/workflow/steps/0/run",
  ],
  [
    "a route keyed by operation",
    `${document}values: { routes: { notes.save: fast } }\n`,
    "/values/routes/notes.save",
  ],
  [
    "a law",
    `${document}laws: { short: { says: Short notes., at: save, requires: { notes.limit: { atMost: 9 } } } }\n`,
    "/laws/short/requires/notes.limit",
  ],
];
for (const [what, config, pointer] of references)
  test(`${what} that names the block refuses the removal and is listed`, async () => {
    await using p = await blockProject(config);
    writeBlock(join(p.root, "notes"), NOTES);
    expect(await p.call("block.remove", { name: "notes" })).toMatchObject({
      ok: false,
      error: { code: "INPUT_CONFLICT", observed: [pointer] },
    });
    expect(p.read()).toBe(config);
  });

const declare = (root: string, fields: object) => {
  const file = join(root, "notes/forge.block.json");
  const manifest = JSON.parse(readFileSync(file, "utf8")) as {
    operations: Record<string, object>;
  };
  Object.assign(manifest.operations["notes.save"]!, fields);
  writeFileSync(file, JSON.stringify(manifest));
};
const rename = (config: string) =>
  config.replace(
    "{ path: ./notes }",
    "{ path: ./notes }\n    rename: { notes: jot }",
  );

for (const [what, cli, command, project] of [
  ["its own CLI spelling", "memo.save", "npx forge memo save", document],
  [
    "a CLI spelling under another block's noun",
    "work.note.save",
    "npx forge work note save --key a",
    document,
  ],
  [
    "a renamed instance's name in place of a two-word CLI spelling",
    "memo.save",
    "npx forge jot save",
    rename(document),
  ],
  [
    "a renamed instance's longer CLI spelling",
    "memo.note.save",
    "npx forge jot note save",
    rename(document),
  ],
] as const)
  test(`a check command that uses ${what} refuses the removal`, async () => {
    const config = project.replace("git --version", command);
    await using p = await blockProject(config);
    writeBlock(join(p.root, "notes"), NOTES);
    declare(p.root, { cli });
    expect(await p.call("block.remove", { name: "notes" })).toMatchObject({
      ok: false,
      error: {
        code: "INPUT_CONFLICT",
        observed: ["/blocks/check/config/commands/probe"],
      },
    });
    expect(p.read()).toBe(config);
  }, 30_000);

for (const [what, cli, command, project] of [
  [
    "another command under the same noun",
    "work.note.save",
    "npx forge work list",
    document,
  ],
  [
    "a CLI spelling that the instance's rename replaced",
    "memo.save",
    "npx forge memo save",
    rename(document),
  ],
] as const)
  test(`a check command that uses ${what} does not refuse the removal`, async () => {
    await using p = await blockProject(
      project.replace("git --version", command),
    );
    writeBlock(join(p.root, "notes"), NOTES);
    declare(p.root, { cli });
    expect(
      p.ok(await p.call("block.remove", { name: "notes" })).operationsKnown,
    ).toBe(true);
  }, 30_000);

for (const [what, command, fields] of [
  ["quoted words", `npx forge "notes" 'save'`, {}],
  ["a former name", "npx forge memo save", { formerly: ["memo.save"] }],
  ["a global flag first", "npx forge --json notes save", {}],
] as const)
  test(`a check command that calls the block with ${what} refuses the removal`, async () => {
    const config = document.replace(
      "{ probe: git --version }",
      JSON.stringify({ probe: command }),
    );
    await using p = await blockProject(config);
    writeBlock(join(p.root, "notes"), NOTES);
    declare(p.root, fields);
    expect(await p.call("block.remove", { name: "notes" })).toMatchObject({
      ok: false,
      error: {
        code: "INPUT_CONFLICT",
        observed: ["/blocks/check/config/commands/probe"],
      },
    });
    expect(p.read()).toBe(config);
  }, 30_000);

test("text that only resembles the block's name does not refuse the removal", async () => {
  await using p = await blockProject(
    `${document}values: { file: notes.md, title: Release notes, link: /values/notes }\nlaws: { short: { says: Short notes., at: save, requires: { /values/notes: { atMost: 9 } } } }\n`,
  );
  writeBlock(join(p.root, "notes"), NOTES);
  p.ok(await p.call("block.remove", { name: "notes" }));
});

test("a built-in block is refused with a command that turns it off, configured or not", async () => {
  await using p = await blockProject(document);
  for (const name of ["work", "memory"]) {
    const reply = await p.call("block.remove", { name });
    expect(reply).toMatchObject({
      ok: false,
      error: { code: "INPUT_INVALID" },
    });
    if (reply.ok) throw new Error("expected a refusal");
    const input = /--input '(.*)'$/.exec(reply.error.repair ?? "")?.[1];
    p.ok(await p.call("config.apply", JSON.parse(input ?? "")));
    expect(
      yamlConfigCodec.decode(p.read(), DEFAULT_PARSE_LIMITS),
    ).toMatchObject({ value: { blocks: { [name]: { enabled: false } } } });
  }
});

test("a block with broken or missing files can be removed, and the result says what is unknown", async () => {
  await using p = await blockProject(document);
  writeBlock(join(p.root, "notes"), NOTES);
  writeFileSync(join(p.root, "notes/forge.block.json"), "{");
  const dry = { name: "notes", dryRun: true };
  expect(p.ok(await p.call("block.remove", dry)).operationsKnown).toBe(false);
  rmSync(join(p.root, "notes"), { recursive: true });
  const removed = p.ok(await p.call("block.remove", { name: "notes" }));
  expect(removed.operationsKnown).toBe(false);
  expect(
    (removed.kept as { command?: string }[]).map(({ command }) => command),
  ).toContain("npx forge block revoke <digest>");
  expect(p.read()).toBe(head + tail);
});

test("an unknown name lists the configured names and creates nothing", async () => {
  await using p = await blockProject(document);
  expect(await p.call("block.remove", { name: "nope" })).toMatchObject({
    ok: false,
    error: { code: "NOT_FOUND", observed: ["check", "notes", "work"] },
  });
  expect(p.read()).toBe(document);
});

test("an installed package stays, and only a valid package name is put in a command", async () => {
  for (const [name, command] of [
    ["@example/notes", "npm uninstall @example/notes"],
    ["x; touch y", undefined],
  ]) {
    await using p = await blockProject(
      document.replace("path: ./notes", `package: "${name}"`),
    );
    const { kept } = p.ok(await p.call("block.remove", { name: "notes" }));
    expect((kept as { command?: string }[])[0]?.command).toBe(command);
  }
});

test("removing and adding a block again finds its records and approvals", async () => {
  await using p = await blockProject(document);
  initProjectManifest(p.root);
  writeBlock(join(p.root, "notes"), NOTES);
  const { digest } = p.ok(await p.call("block.check", { path: "./notes" }));
  await p.owner("block.admit", { digest });
  await p.owner("config.grant", { digest, effects: ["notes:write"] });
  p.ok(await p.call("notes.save", { key: "a", text: "first" }));
  const { kept } = p.ok(await p.call("block.remove", { name: "notes" }));
  expect((kept as { command?: string }[]).map((k) => k.command)).toEqual([
    undefined,
    `npx forge block revoke ${String(digest)}`,
    "npx forge block withdraw example.org/notes",
    undefined,
  ]);
  expect((await p.call("notes.save", { key: "b" })).ok).toBe(false);
  expect(p.ok(await p.call("block.add", { path: "./notes" }))).toMatchObject({
    digest,
    admitted: true,
  });
  expect(
    await p.call("notes.save", { key: "a", text: "second" }),
  ).toMatchObject({ ok: false, error: { code: "REVISION_CONFLICT" } });
  p.ok(await p.call("notes.save", { key: "b", text: "second" }));
});

test("an agent reaches block.remove over MCP when the project exposes it", async () => {
  await using p = await blockProject(
    `${document}mcp: { expose: [block.remove] }\n`,
  );
  const handlers = createMcpHandlers(
    p.assembly.mcpCatalog,
    { expose: ["block.remove"] },
    localCall(p.assembly),
  );
  expect(handlers.listTools().map(({ name }) => name)).toContain(
    "block_remove",
  );
  expect(
    await handlers.callTool("block_remove", { name: "notes", dryRun: true }),
  ).toMatchObject({ ok: true, result: { dryRun: true } });
});

test("the config text of a dry run reaches only the caller and is stored nowhere, over the CLI or MCP", async () => {
  const marker = "PRIVATE-CONFIG-LINE-7731";
  await using p = await blockProject(
    `${document}mcp: { expose: [block.remove] }\n# ${marker}\n`,
  );
  writeBlock(join(p.root, "notes"), NOTES);
  const { digest } = p.ok(await p.call("block.check", { path: "./notes" }));
  await p.owner("block.admit", { digest });
  const handlers = createMcpHandlers(
    p.assembly.mcpCatalog,
    { expose: ["block.remove"] },
    localCall(p.assembly),
  );
  const planned = p.ok(
    await p.call("block.remove", { name: "notes" }, { dryRun: true }),
  );
  expect(planned.text).toContain(marker);
  expect(
    JSON.stringify(
      await handlers.callTool("block_remove", { name: "notes", dryRun: true }),
    ),
  ).toContain(marker);
  const refused = await p.call("block.remove", {
    name: "notes",
    dryRun: true,
    expectRevision: digest,
  });
  expect(refused.ok).toBe(false);
  expect(JSON.stringify(refused)).not.toContain(marker);
  await p.assembly.close();

  const sandbox = dirname(p.root);
  const files = readdirSync(sandbox, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
  expect(files.some((file) => file.startsWith(join(sandbox, "device")))).toBe(
    true,
  );
  expect(files.filter((file) => readFileSync(file).includes(marker))).toEqual([
    p.file,
  ]);
});

test("template ownership records of the block's own keys go with it, and no others", async () => {
  const own = (pointer: string) =>
    `  ${pointer}: { from: a/b@1.0.0, baseline: "sha256:${"0".repeat(64)}" }\n`;
  const kept = `${head}${tail}values: { notes: 1 }\nowners:\n${own("/values/notes")}`;
  await using p = await blockProject(
    `${kept}${own("/blocks/notes/source")}`.replace(tail, entry + tail),
  );
  p.ok(await p.call("block.remove", { name: "notes" }));
  expect(p.read()).toBe(kept);
});
