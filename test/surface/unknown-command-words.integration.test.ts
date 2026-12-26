import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ResultEnvelope } from "../../src/generated/types.ts";
import { validateResultEnvelope } from "../../src/generated/validators.ts";
import { dispatch } from "../../src/surface/dispatch.ts";
import { createMcpHandlers } from "../../src/surface/mcp.ts";
import {
  reportFixture,
  stageFeedback,
  withDeviceReportState,
} from "../blocks/report/fixtures.ts";
import { namespace } from "../blocks/report/probes.ts";
import { candidate, fakeCatalog } from "./fixtures/catalog.ts";

setDefaultTimeout(30_000);

const WORD = "private-client-name";
const HELP = "Run forge --help to list commands.";
const work = { work: { source: { builtin: "forge/work" } } };

async function reports(device: string) {
  return withDeviceReportState(device, async (state) => {
    const owner = await state.open(false);
    return owner?.list(namespace) ?? [];
  });
}

function refusal(envelope: ResultEnvelope | undefined) {
  if (envelope === undefined || envelope.ok)
    throw new Error("Expected a refusal");
  expect(validateResultEnvelope(envelope).ok).toBe(true);
  expect(envelope.error.code).toBe("UNKNOWN_COMMAND");
  return envelope.error;
}

for (const args of [["memroy"], ["mcp", "install"]]) {
  test(`CLI points to help for ${args.join(" ")}`, async () => {
    using f = reportFixture();
    f.configure(work);
    await f.withAssembly(async ({ cli }) => {
      for (const format of ["--text", "--json"]) {
        const reply = await cli([...args, format]);
        expect(reply.exitCode).toBe(3);
        expect(refusal(reply.envelope).hint).toBe(HELP);
        expect(reply.stdout).toContain(HELP);
        expect(reply.stdout).not.toContain(args.at(-1)!);
      }
    });
  });
}

test("an unregistered word is neither printed nor stored by the CLI, as noun or verb", async () => {
  using f = reportFixture();
  f.configure(work);
  mkdirSync(f.device, { recursive: true });
  await f.withAssembly(async ({ cli }) => {
    for (const [args, message] of [
      [[WORD], "Unknown command"],
      [[WORD, "list"], "Unknown command"],
      [[`${WORD}.list`], "Unknown command"],
      [["issue", WORD], "Unknown issue command"],
      [[`issue.${WORD}`], "Unknown issue command"],
      [["catalog", "describe", `${WORD}.list`], "Unknown command"],
      [["catalog", "describe", `issue.${WORD}`], "Unknown issue command"],
      [
        ["catalog", "call", "--input", JSON.stringify({ op: `issue.${WORD}` })],
        "Unknown issue command",
      ],
    ] as const)
      for (const format of ["--json", "--text"]) {
        const reply = await cli([...args, format]);
        expect(reply.exitCode).toBe(3);
        expect(refusal(reply.envelope)).toEqual({
          code: "UNKNOWN_COMMAND",
          message,
          hint: HELP,
          retry: "never",
          repair:
            "Run forge --help to list commands and find help for this operation.",
          disposition: { retry: "unsafe" },
        });
        expect(reply.stdout).toContain(message);
        expect(reply.stdout).toContain(HELP);
        expect(reply.stdout).not.toContain(WORD);
      }
    for (const args of [[WORD], ["issue", WORD]]) {
      const help = await cli([...args, "--help"]);
      expect(help.stdout).toContain("No matching commands.");
      expect(help.stdout).not.toContain(WORD);
    }
  });
  const rows = await reports(f.device);
  expect(JSON.stringify(rows)).not.toContain(WORD);
  expect(
    rows
      .map(({ value }) => value as { op: string; summary: string })
      .map(({ op, summary }) => [op, summary])
      .sort(),
  ).toEqual([
    ["unknown", "Unknown command"],
    ["unknown", "Unknown issue command"],
  ]);
});

test("an unregistered word is not returned by MCP catalog.call or catalog.describe", async () => {
  using f = reportFixture();
  f.configure(work);
  await f.withAssembly(async ({ assembly }) => {
    const reported: unknown[] = [];
    const handlers = createMcpHandlers(
      assembly.mcpCatalog,
      { expose: ["issue.list"] },
      { onReportFailure: (failure) => reported.push(failure) },
    );
    for (const tool of ["catalog_call", "catalog_describe"])
      for (const [op, message] of [
        [`${WORD}.list`, "Unknown command"],
        [`issue.${WORD}`, "Unknown issue command"],
      ] as const) {
        const reply = await handlers.callTool(tool, { op });
        expect(refusal(reply)).toMatchObject({ message, hint: HELP });
        expect(JSON.stringify(reply)).not.toContain(WORD);
      }
    expect(reported).toHaveLength(2);
    expect(JSON.stringify(reported)).not.toContain(WORD);
    const board = await handlers.callTool("catalog_call", {
      op: "board.serve-missing",
    });
    expect(refusal(board).hint).toBe(
      "Enable the forge/board block in .forge/config.yaml to use board.",
    );
  });
});

test("a typo keeps its catalog suggestion and a registered name may be shown", async () => {
  using f = reportFixture();
  f.configure(work);
  await f.withAssembly(async ({ cli }) => {
    const typo = await cli(["issue", "lsit"]);
    expect(refusal(typo.envelope).suggest).toContain("issue.list");
    expect(typo.stdout).toContain(HELP);
    expect(typo.stdout).not.toContain("lsit");
  });
  const hidden = await dispatch(
    fakeCatalog([candidate("sample.write", { callers: ["human"] })]),
    "catalog.describe",
    { op: "sample.write" },
    { caller: "agent" },
  );
  expect(refusal(hidden).message).toBe("Unknown operation: sample.write");
});

test("a command whose built-in block is off names the block and keeps its code and exit", async () => {
  using f = reportFixture();
  f.configure({});
  await f.withAssembly(async ({ cli }) => {
    for (const [args, block] of [
      [["board"], "board"],
      [["board", "token", "create"], "board"],
      [["auth", "login"], "cloud"],
      [["catalog", "describe", "board.token-create"], "board"],
    ] as const) {
      const reply = await cli([...args]);
      const noun = block === "cloud" ? "auth" : "board";
      expect(reply.exitCode).toBe(3);
      expect(refusal(reply.envelope)).toEqual({
        code: "UNKNOWN_COMMAND",
        message: "Unknown command",
        retry: "never",
        repair:
          "Run forge --help to list commands and find help for this operation.",
        disposition: { retry: "unsafe" },
        hint: `Enable the forge/${block} block in .forge/config.yaml to use ${noun}.`,
      });
      expect((await cli([...args, "--text"])).stdout).toContain(
        `hint: Enable the forge/${block} block`,
      );
    }
    expect(refusal((await cli(["issue", "list"])).envelope).hint).toMatchObject(
      { template: "delivery" },
    );
    expect(refusal((await cli([WORD])).envelope)).toHaveProperty("hint", HELP);
  });
});

test("an unreadable report owner refuses without returning the typed verb", async () => {
  using f = reportFixture();
  f.configure({
    feedback: { source: { path: "./missing" }, rename: { feedback: "report" } },
  });
  await f.withAssembly(async ({ cli }) => {
    const reply = await cli(["report", WORD]);
    expect(reply.envelope).toMatchObject({
      ok: false,
      error: { code: "PROVIDER_MISSING" },
    });
    expect(reply.stdout).not.toContain(WORD);
  });
});

test("a registered operation of a broken block keeps its name in the refusal", async () => {
  using f = reportFixture();
  const source = { builtin: "forge/check" };
  const config = { commands: { test: "tool && other" } };
  for (const [block, op] of [
    [{ source, config }, "check.run"],
    [{ source, config, rename: { check: "verify" } }, "verify.run"],
  ] as const) {
    f.configure({ check: block });
    await f.withAssembly(async ({ cli }) => {
      expect((await cli(op.split("."))).envelope).toMatchObject({
        ok: false,
        op,
        error: { code: "INPUT_INVALID" },
      });
      const unknown = await cli([op.split(".")[0]!, WORD]);
      expect(unknown.envelope).not.toHaveProperty("op");
      expect(unknown.stdout).not.toContain(WORD);
    });
  }
});

async function expectDeclaredNameOnly(
  f: ReturnType<typeof reportFixture>,
  noun: string,
  verb: string,
) {
  await f.withAssembly(async ({ cli }) => {
    const refused = await cli([noun, verb]);
    expect(refused.exitCode).not.toBe(3);
    expect(refused.envelope).toMatchObject({
      ok: false,
      op: `${noun}.${verb}`,
    });
    for (const args of [
      [noun, WORD],
      [WORD, verb],
    ]) {
      const unknown = await cli(args);
      refusal(unknown.envelope);
      expect(unknown.envelope).not.toHaveProperty("op");
      expect(unknown.stdout).not.toContain(WORD);
    }
  });
}

test("a custom block with a readable manifest and missing docs keeps its declared name", async () => {
  using f = reportFixture();
  rmSync(join(stageFeedback(f.root), "docs.json"));
  f.configure({ feedback: { source: { path: "./feedback" } } });
  await expectDeclaredNameOnly(f, "feedback", "create");
});

test("a misspelled built-in source keeps its renamed declared name", async () => {
  using f = reportFixture();
  f.configure({
    verify: {
      source: { builtin: "forge/chekc" },
      rename: { check: "verify" },
      config: { commands: {} },
    },
  });
  await expectDeclaredNameOnly(f, "verify", "run");
});
