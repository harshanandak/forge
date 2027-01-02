import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssembly, localCall } from "../../src/assembly/index.ts";
import { validateResultEnvelope } from "../../src/generated/validators.ts";
import { runCli } from "../../src/surface/cli.ts";

const NO_MATCH = "  No matching commands.\n";

async function helpIn(
  config: string | undefined,
  run: (
    help: (...args: string[]) => ReturnType<typeof runCli>,
  ) => Promise<void>,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "forge-disabled-help-"));
  if (config !== undefined) {
    mkdirSync(join(root, ".forge"));
    writeFileSync(join(root, ".forge/config.yaml"), config);
  }
  const assembly = await createAssembly({
    root,
    deviceRoot: join(root, "device"),
  });
  try {
    await run((...args) =>
      runCli(assembly.catalog, [...args, "--help"], localCall(assembly)),
    );
  } finally {
    await assembly.close();
    rmSync(root, { recursive: true, force: true });
  }
}

const project = (blocks: object) =>
  JSON.stringify({ schemaVersion: "forge.config/1", blocks });

test("help names the built-in block that is not enabled, by declared noun or CLI alias", async () => {
  await helpIn(project({}), async (help) => {
    for (const [args, block] of [
      [["serve"], "forge/serve"],
      [["serve", "device"], "forge/serve"],
      [["serve", "init"], "forge/serve"],
      [["serve.init"], "forge/serve"],
      [["lane"], "forge/work"],
      [["why"], "forge/work"],
      [["auth", "login"], "forge/cloud"],
    ] as const) {
      const reply = await help(...args);
      const noun = args[0].split(".")[0]!;
      expect(reply.exitCode).toBe(0);
      expect(reply.stdout).toContain(
        `${NO_MATCH}  Enable the ${block} block in .forge/config.yaml to use ${noun}.\n`,
      );
    }
  });
}, 30_000);

test("help JSON carries the note as a warning and keeps its result", async () => {
  await helpIn(project({}), async (help) => {
    const serve = await help("serve", "--json");
    const unknown = await help("missing", "--json");
    expect(validateResultEnvelope(serve.envelope).ok).toBe(true);
    expect(serve.envelope).toEqual({
      ...unknown.envelope,
      warnings: [
        {
          code: "UNAVAILABLE",
          message:
            "Enable the forge/serve block in .forge/config.yaml to use serve.",
        },
      ],
    });
    expect(unknown.envelope.warnings).toEqual([]);
  });
}, 30_000);

test("an unknown word gets no block note", async () => {
  await helpIn(project({}), async (help) => {
    const reply = await help("missing");
    expect(reply.exitCode).toBe(0);
    expect(reply.stdout).toContain(`${NO_MATCH}\nFlags:`);
  });
}, 30_000);

test("a switched-off block is named while an enabled or renamed one is not", async () => {
  const source = { builtin: "forge/serve" };
  await helpIn(project({ serve: { source, enabled: false } }), async (help) => {
    expect((await help("serve")).stdout).toContain("Enable the forge/serve");
  });
  await helpIn(project({ serve: { source } }), async (help) => {
    expect((await help("serve", "missing")).stdout).toContain(
      `${NO_MATCH}\nFlags:`,
    );
  });
  await helpIn(
    project({ mine: { source, rename: { serve: "forum" } } }),
    async (help) => {
      expect((await help("serve")).stdout).toContain(`${NO_MATCH}\nFlags:`);
    },
  );
}, 30_000);

test("help still answers outside a project and with an unreadable config", async () => {
  for (const config of [undefined, "blocks: [unclosed"])
    await helpIn(config, async (help) => {
      for (const args of [[], ["serve"], ["missing"]]) {
        const reply = await help(...args);
        expect(reply.exitCode).toBe(0);
        expect(reply.stdout).toStartWith("Usage: forge");
      }
      expect((await help("serve")).stdout.includes("Enable the")).toBe(
        config === undefined,
      );
    });
}, 30_000);
