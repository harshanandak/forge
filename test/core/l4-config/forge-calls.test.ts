import { expect, setDefaultTimeout, test } from "bun:test";
import { commandArguments } from "../../../src/blocks/check/command.ts";
import type { McpCandidate } from "../../../src/contract/mcp.ts";
import { splitCommand } from "../../../src/core/config/forge-calls.ts";
import { takeOutBlock } from "../../../src/core/config/remove-block.ts";
import type { BlockManifest } from "../../../src/generated/types.ts";
import { runCli } from "../../../src/surface/cli.ts";

setDefaultTimeout(5_000);

const declaration: McpCandidate["declaration"] = {
  input: "schema.json",
  output: "schema.json",
  context: "device",
  effects: ["notes:write"],
  idempotent: true,
  callers: ["human", "agent"],
  stability: "stable",
};

function refuses(
  command: unknown,
  extra: Partial<McpCandidate["declaration"]> = {},
  rename?: Record<string, string>,
): boolean {
  const document = {
    blocks: {
      notes: { source: { path: "./notes" }, ...(rename ? { rename } : {}) },
      check: { config: { commands: { probe: command } } },
    },
  };
  const manifest = {
    operations: { "notes.save": { ...declaration, ...extra } },
  } as unknown as BlockManifest;
  try {
    takeOutBlock(document, "notes", "r", { blockManifest: () => manifest });
    return false;
  } catch (error) {
    expect(error).toMatchObject({ error: { code: "INPUT_CONFLICT" } });
    return true;
  }
}

async function runs(argv: readonly string[]): Promise<string | undefined> {
  let ran: string | undefined;
  await runCli(
    {
      list: () => [
        {
          op: "notes.save",
          admitted: true,
          declaration: { ...declaration, formerly: ["memo.save"] },
          docs: { title: "Save", summary: "Save.", examples: [] },
          inputSchema: { type: "object" },
        },
      ],
      invoke: (request) => {
        ran = request.op;
        return Promise.resolve({
          ok: true,
          op: request.op,
          status: "OK",
          result: {},
          warnings: [],
        });
      },
    },
    argv,
  );
  return ran;
}

test("a command is split into the words the check engine starts", () => {
  for (const text of [
    'npx forge "notes" save',
    "npx forge 'notes' sa\"ve\"",
    "a  b\tc\nd ",
    '"C:\\program files\\forge.cmd" notes "" save',
    `sh -c 'npx forge "notes" save'`,
    "a\\ b",
    "a && b",
    "a;b",
    "a | b",
    "a > b",
    "a `b`",
    "a $(b)",
    'a "b',
    "a 'x;y'",
  ]) {
    const { words, understood } = splitCommand(text);
    if (understood) expect(commandArguments(text)).toEqual([...words]);
    else expect(() => commandArguments(text)).toThrow();
  }
});

for (const command of [
  "npx forge notes save",
  'npx forge "notes" save',
  "npx forge 'notes' 'save'",
  "npx forge memo save",
  "npx forge notes.save",
  "npx forge --json notes save",
  "npx forge notes --text save",
  "npx forge --dry-run --input '{}' notes save",
  "npx forge --input={} --json memo save",
])
  test(`the command line runs the block for ${command}, so the removal is refused`, async () => {
    const argv = commandArguments(command);
    expect(await runs(argv.slice(2))).toBe("notes.save");
    const former = { formerly: ["memo.save"] };
    expect(refuses(command, former)).toBe(true);
    expect(refuses({ argv }, former)).toBe(true);
  });

for (const command of [
  "forge-next notes save",
  "node_modules/.bin/forge notes save",
  "node_modules\\.bin\\forge.cmd notes save",
  '"C:\\Program Files\\nodejs\\Forge.EXE" notes save',
  "npx @southbrick/forge@0.0.18 notes save",
  "./dist/bin/forge.js notes save",
  "npm exec forge -- notes save",
  "npx forge --unknown notes save",
  "npx forge --hook notes.save",
  "npx forge catalog call notes.save",
  `npx forge catalog call --input '{"op":"notes.save"}'`,
  `sh -c "npx forge 'notes' save"`,
  "cd app && npx forge --json notes save; echo done",
  'npx forge "notes save',
])
  test(`${command} refuses the removal`, () => {
    expect(refuses(command)).toBe(true);
  });

test("former names follow the instance's renames, as on the command line", () => {
  const extra = { formerly: ["notes.keep", "memo.save"] };
  expect(refuses("npx forge jot keep", extra, { notes: "jot" })).toBe(true);
  expect(refuses("npx forge memo save", extra, { memo: "old" })).toBe(false);
  expect(refuses("npx forge old save", extra, { memo: "old" })).toBe(true);
});

test("a one-word shorthand of the block's own command line name refuses the removal", () => {
  const extra = { cli: "memo.save", shorthand: true, args: ["message"] };
  expect(refuses("npx forge memo hello", extra)).toBe(true);
});

for (const command of [
  "npx forge memo list",
  "npx forge work list --title notes",
  'npx forge --input \'{"title":"notes"}\' work list',
  "npx forge work list && npx eslint .",
  "npx forger notes save",
  "notes save forge",
  "git --version",
])
  test(`${command} does not refuse the removal`, () => {
    expect(refuses(command, { formerly: ["memo.save"] })).toBe(false);
  });
