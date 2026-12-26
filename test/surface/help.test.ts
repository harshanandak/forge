import { expect, test } from "bun:test";
import { runCli } from "../../src/surface/cli.ts";
import { candidate, fakeCatalog } from "./fixtures/catalog.ts";
import {
  validateDocsRecords,
  validateOperationDeclaration,
} from "../../src/generated/validators.ts";
import { renderExample } from "../../src/contract/example.ts";

test("PowerShell JSON fallback keeps a phrase inside one native argument", () => {
  const example = renderExample(
    "sample.echo",
    {
      title: "Echo",
      summary: "Echo.",
      examples: [{ input: { value: "First task", labels: ["release"] } }],
    },
    { oneOf: [candidate().inputSchema] },
  );
  expect(example.split("\n    PowerShell 5.1: ")[1]?.split("\n")[0]).toBe(
    String.raw`forge sample echo --input '{\"value\":\"First\u0020task\",\"labels\":[\"release\"]}'`,
  );
  expect(example.split("\n")[0]).toBe(
    `POSIX: forge sample echo --input '{"value":"First task","labels":["release"]}'`,
  );
}, 30000);

test("documentation examples require an input or runnable command", () => {
  const doc = (example: object) => ({
    operations: {
      "sample.echo": {
        title: "Echo",
        summary: "Echo a value.",
        examples: [example],
      },
    },
  });
  expect(validateDocsRecords(doc({})).ok).toBe(false);
  expect(validateDocsRecords(doc({ input: { value: "hello" } })).ok).toBe(true);
  expect(
    validateDocsRecords(doc({ command: "forge sample echo hello" })).ok,
  ).toBe(true);
}, 30000);

test("help is concise text by default and the full contract needs --json", async () => {
  const entry = {
    ...candidate(),
    docs: {
      title: "Echo",
      summary: "Echo a value.",
      examples: [{ input: { value: "hello" } }],
    },
  };
  const catalog = fakeCatalog([entry]);
  for (const args of [[], ["--help"], ["--help", "--text"]]) {
    const reply = await runCli(catalog, args);
    expect(reply.stdout).toStartWith("Usage: forge");
    expect(reply.stdout).toContain("sample");
    expect(reply.stdout).toContain("--help --json");
    expect(reply.stdout).not.toContain("inputSchema");
    expect(reply.stdout.length).toBeLessThan(2000);
  }
  const noun = await runCli(catalog, ["sample", "--help"]);
  expect(noun.stdout).toContain("echo <value>");
  expect(noun.stdout).toContain("Echo a value.");
  expect(noun.stdout).not.toContain("Example:");
  const verb = await runCli(catalog, ["sample", "echo", "--help"]);
  expect(verb.stdout).toContain("forge sample echo hello");
  expect(noun.stdout).not.toContain("catalog describe <op>");
  expect(
    JSON.parse((await runCli(catalog, ["sample", "--help", "--json"])).stdout),
  ).toMatchObject({ ok: true, result: { operations: [entry] } });
  expect(catalog.calls).toHaveLength(0);
  expect(
    (
      await runCli(catalog, [
        "sample",
        "echo",
        "--input",
        JSON.stringify(entry.docs.examples[0]?.input),
      ])
    ).exitCode,
  ).toBe(0);
}, 30000);

test("only help or a command that matches nothing asks which block is disabled", async () => {
  const asked: string[] = [];
  const catalog = {
    ...fakeCatalog(),
    disabledBlockHint(noun: string) {
      asked.push(noun);
      return noun === "other" ? "Enable it." : undefined;
    },
  };
  for (const args of [
    ["--help"],
    ["sample", "--help"],
    ["sample", "echo", "--help"],
    ["sample", "missing", "--help"],
    ["sample", "echo", "hello"],
  ])
    await runCli(catalog, args);
  expect(asked).toEqual([]);
  const run = await runCli(catalog, ["other", "run"]);
  expect(run.envelope).toMatchObject({ error: { hint: "Enable it." } });
  const other = await runCli(catalog, ["other", "run", "--help"]);
  expect(other.stdout).toContain("  No matching commands.\n  Enable it.\n");
  const unknown = await runCli(catalog, ["missing", "--help"]);
  expect(unknown.stdout).toContain("  No matching commands.\n\n");
  expect(asked).toEqual(["other", "other", "missing"]);
}, 30000);

test("help uses resolved arguments while JSON keeps references, and command examples follow the noun", async () => {
  const entry = candidate("verify.show");
  const catalog = fakeCatalog([
    {
      ...entry,
      inputSchema: { $ref: "https://example.com/input.json" },
      argumentSchema: entry.inputSchema,
      docs: {
        title: "Read a value",
        summary: "Read a value.",
        examples: [
          { command: "forge check show --value hello; forge check list" },
        ],
      },
    },
  ]);
  const reply = await runCli(catalog, ["verify", "show", "--help"]);
  expect(reply.stdout).toContain("verify show <value>");
  expect(reply.stdout).toContain(
    "forge verify show --value hello; forge verify list",
  );
  expect(
    (await runCli(catalog, ["verify", "show", "--value", "hello"])).envelope,
  ).toMatchObject({ ok: true, result: { value: "hello" } });
  expect(
    (await runCli(catalog, ["verify", "--help", "--json"])).stdout,
  ).toContain("https://example.com/input.json");
}, 30000);

test("verb help derives every flag, type, meaning and requirement from resolved schemas", async () => {
  const entry = candidate();
  const catalog = fakeCatalog([
    {
      ...entry,
      argumentSchema: {
        ...entry.inputSchema,
        properties: {
          value: {
            type: "string",
            description: "The text to echo.\nKept as supplied.",
          },
          labels: {
            type: "array",
            items: { type: "string" },
            description: "Match all labels.",
          },
          limit: { type: "integer", description: "Maximum results." },
          preRelease: { type: "boolean", description: "Include previews." },
        },
      },
    },
  ]);
  const reply = await runCli(catalog, ["sample", "echo", "--help"]);
  for (const line of [
    "--value <string> (required)  The text to echo. Kept as supplied.",
    "--labels <string[]> (optional)  Match all labels.",
    "--limit <integer> (optional)  Maximum results.",
    "--pre-release <boolean> (optional)  Include previews.",
  ])
    expect(reply.stdout).toContain(line);
}, 30000);

test("input-only fields are named with the --input note and never render as flags", async () => {
  const base = candidate("sample.propose");
  const entry = {
    ...base,
    declaration: { ...base.declaration, args: [] },
    docs: {
      title: "Propose",
      summary: "Propose.",
      examples: [
        {
          input: {
            title: "Use local storage",
            snapshot_rev: `sha256:${"a".repeat(64)}`,
          },
        },
      ],
    },
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "The title." },
        expectRevision: { type: "integer", description: "Expected revision." },
        intent_id: { type: "string", description: "Retry key." },
        snapshot_rev: { type: "string", description: "Revision token." },
      },
      required: ["title", "intent_id"],
      additionalProperties: false,
    },
  };
  const catalog = fakeCatalog([entry]);
  const reply = await runCli(catalog, ["sample", "propose", "--help"]);
  expect(reply.stdout).toContain("  sample propose --input <JSON>\n");
  expect(reply.stdout).toContain(
    "intent_id <string> (required, --input only)  Retry key.",
  );
  expect(reply.stdout).toContain(
    "snapshot_rev <string> (optional, --input only)  Revision token.",
  );
  expect(reply.stdout).toContain(
    "--expect-revision <integer> (optional)  Expected revision.",
  );
  expect(reply.stdout).toContain(
    `forge sample propose --input '{"title":"Use local storage","snapshot_rev":"sha256:${"a".repeat(64)}"}'`,
  );
  expect(reply.stdout).not.toContain("undefined");
  expect(reply.stdout).not.toContain("--intent-id");
  expect(reply.stdout).not.toContain("--intent_id");
  expect(reply.stdout).not.toContain("--snapshot-rev");
  expect(reply.stdout).not.toContain("--snapshot_rev");
  const refused = await runCli(catalog, [
    "sample",
    "propose",
    "--snapshot_rev",
    "x",
  ]);
  expect(refused.exitCode).not.toBe(0);
  expect(
    (
      await runCli(catalog, [
        "sample",
        "propose",
        "--input",
        '{"title":"t","intent_id":"i","snapshot_rev":"s"}',
      ])
    ).exitCode,
  ).toBe(0);
}, 30_000);

test("help shows a flag only where the CLI accepts one", async () => {
  const base = candidate("sample.save");
  const entry = {
    ...base,
    declaration: { ...base.declaration, args: ["text"] },
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "What to save." },
        json: { type: "string", description: "Raw data." },
        dryRun: { type: "boolean", description: "Only plan." },
        project: { type: "string", description: "The project." },
      },
      required: ["text"],
      additionalProperties: false,
    },
  };
  const catalog = fakeCatalog([entry]);
  const reply = await runCli(catalog, ["sample", "save", "--help"]);
  for (const line of [
    "  sample save <text>\n",
    "  text <string> (required, positional)  What to save.",
    "  json <string> (optional, --input only)  Raw data.",
    "  dryRun <boolean> (optional, --input only)  Only plan.",
    "  --project <string> (optional)  The project.",
  ])
    expect(reply.stdout).toContain(line);
  const exit = async (...args: string[]) =>
    (await runCli(catalog, ["sample", "save", ...args])).exitCode;
  expect(await exit("note", "--project", "a")).toBe(0);
  expect(await exit("--text", "note")).not.toBe(0);
  expect(await exit("note", "--json", "x")).not.toBe(0);
}, 30_000);

test("complex examples name POSIX and PowerShell quoting separately", async () => {
  const entry = {
    ...candidate(),
    inputSchema: {
      type: "object",
      properties: {
        value: { type: "string" },
        labels: { type: "array", items: { type: "string" } },
      },
    },
    docs: {
      title: "Echo",
      summary: "Echo.",
      examples: [{ input: { value: "hello", labels: ["release"] } }],
    },
  };
  const reply = await runCli(fakeCatalog([entry]), [
    "sample",
    "echo",
    "--help",
  ]);
  expect(reply.stdout).toContain("POSIX:");
  expect(reply.stdout).toContain("PowerShell 5.1:");
  expect(reply.stdout).toContain("--labels");
}, 30000);

test("examples use portable double quotes for scalar phrases and JSON for undeclared flags", async () => {
  const base = candidate();
  const entry = {
    ...base,
    docs: {
      title: "Echo",
      summary: "Echo.",
      examples: [{ input: { value: "First task" } }],
    },
  };
  expect(
    (await runCli(fakeCatalog([entry]), ["sample", "echo", "--help"])).stdout,
  ).toContain('forge sample echo "First task"');
  const union = {
    ...entry,
    inputSchema: { oneOf: [base.inputSchema] },
    docs: {
      ...entry.docs,
      examples: [{ input: { value: "First task", count: 2 } }],
    },
  };
  const result = await runCli(fakeCatalog([union]), [
    "sample",
    "echo",
    "--help",
  ]);
  expect(result.stdout).toContain("--input '");
  expect(result.stdout).not.toContain("--count 2");
}, 30000);

test("help alias preserves scoped text and JSON help without invoking commands", async () => {
  const catalog = fakeCatalog([candidate()]);
  for (const args of [
    [],
    ["sample"],
    ["sample", "echo"],
    ["sample.echo"],
    ["missing"],
    ["sample", "--json"],
  ]) {
    const expected = await runCli(catalog, [...args, "--help"]);
    const actual = await runCli(catalog, ["help", ...args]);
    expect(expected.exitCode).toBe(0);
    expect(actual).toEqual(expected);
  }
  expect(catalog.calls).toHaveLength(0);
  const literal = await runCli(catalog, ["sample", "echo", "--", "help"]);
  expect(literal.exitCode).toBe(0);
  expect(catalog.calls).toHaveLength(1);
}, 30000);

for (const command of [[], ["auth", "--help"], ["auth", "login", "--help"]]) {
  test(`a CLI rename projects help: ${command.join(" ")}`, async () => {
    const catalog = fakeCatalog([
      candidate("cloud.login", { cli: "auth.login" }),
    ]);
    const reply = await runCli(catalog, command);
    expect(reply.stdout).toContain("auth");
    expect(reply.stdout).not.toContain("forge cloud login");
    expect(catalog.calls).toHaveLength(0);
  }, 30_000);
}
for (const name of ["catalog.list", "sample.echo"]) {
  test(`CLI rename refuses a collision with ${name}`, async () => {
    const catalog = fakeCatalog([
      candidate("cloud.login", { cli: name }),
      candidate("sample.echo"),
    ]);
    const reply = await runCli(catalog, name.split("."));
    expect(JSON.parse(reply.stdout)).toMatchObject({
      error: { code: "NOUN_COLLISION" },
    });
    expect(catalog.calls).toHaveLength(0);
  }, 30_000);
}

for (const command of [["auth", "login"], ["auth.login"]]) {
  test(`a CLI rename dispatches the stable operation: ${command.join(" ")}`, async () => {
    const catalog = fakeCatalog([
      candidate("cloud.login", { cli: "auth.login" }),
    ]);
    const reply = await runCli(catalog, [
      ...command,
      "--input",
      '{"value":"hello"}',
    ]);
    expect(JSON.parse(reply.stdout)).toMatchObject({
      ok: true,
      op: "cloud.login",
    });
    expect(catalog.calls.map((call) => call.op)).toEqual(["cloud.login"]);
    const listing = await runCli(catalog, ["catalog", "list", "--full"]);
    expect(
      (JSON.parse(listing.stdout) as { result: unknown }).result,
    ).toContainEqual(catalog.list()[0]);
  }, 30_000);
}

for (const noun of ["first", "second"]) {
  test(`CLI spelling keeps the configured noun ${noun}`, async () => {
    const entries = ["first", "second"].map((name) => ({
      ...candidate(`${name}.login`, { cli: "auth.login" }),
      declaredOp: "cloud.login",
      rename: { cloud: name },
    }));
    const catalog = fakeCatalog(entries);
    const help = await runCli(catalog, ["--help"]);
    expect(help.exitCode).toBe(0);
    for (const name of ["first", "second"]) expect(help.stdout).toContain(name);
    const reply = await runCli(catalog, [
      noun,
      "login",
      "--input",
      '{"value":"hello"}',
    ]);
    expect(JSON.parse(reply.stdout)).toMatchObject({
      ok: true,
      op: `${noun}.login`,
    });
    expect(catalog.calls.map((call) => call.op)).toEqual([`${noun}.login`]);
  }, 30_000);
}

test("a declared command path works in help and dispatch under the composed noun", async () => {
  const base = candidate("sample.send", { cli: "sample.message.send" });
  const entry = {
    ...base,
    op: "local.send",
    declaredOp: base.op,
    docs: { ...base.docs, examples: [{ input: { value: "hello" } }] },
  };
  const catalog = fakeCatalog([entry]);
  const rootHelp = await runCli(catalog, ["--help"]);
  const nounHelp = await runCli(catalog, ["local", "--help"]);
  const groupHelp = await runCli(catalog, ["local", "message", "--help"]);
  const discovery = await runCli(catalog, [
    "catalog",
    "describe",
    "local.send",
  ]);
  const commandHelp = await runCli(catalog, [
    "local",
    "message",
    "send",
    "--help",
  ]);
  const invoked = await runCli(catalog, ["local", "message", "send", "hello"]);
  const alias = await runCli(catalog, ["local", "send", "hello"]);
  expect(rootHelp.stdout).toContain("message send");
  expect(nounHelp.stdout).toContain("local message send <value>");
  expect(groupHelp.stdout).toContain("local message send <value>");
  expect(discovery.envelope).toMatchObject({
    ok: true,
    result: { op: "local.send", declaration: { cli: "sample.message.send" } },
  });
  expect(commandHelp.stdout).toContain(
    "Example: forge local message send hello",
  );
  expect(invoked.envelope).toMatchObject({ ok: true, op: "local.send" });
  expect(alias.envelope).toMatchObject({
    ok: false,
    error: { code: "UNKNOWN_COMMAND" },
  });
  expect(catalog.calls.map(({ op, input }) => ({ op, input }))).toEqual([
    { op: "local.send", input: { value: "hello" } },
  ]);
}, 30_000);

test("an exact two-word command keeps its positional argument", async () => {
  const catalog = fakeCatalog([
    candidate("sample.send", { cli: "sample.message.send" }),
    candidate("sample.message"),
  ]);
  const reply = await runCli(catalog, ["sample", "message", "send"]);
  expect(reply.envelope).toMatchObject({
    ok: true,
    op: "sample.message",
    result: { value: "send" },
  });
}, 30_000);

test("the operation declaration accepts command paths and rejects empty words", () => {
  const { declaration } = candidate();
  expect(
    validateOperationDeclaration({ ...declaration, cli: "sample.message.send" })
      .ok,
  ).toBe(true);
  expect(
    validateOperationDeclaration({ ...declaration, cli: "sample..send" }).ok,
  ).toBe(false);
}, 30_000);

test("a foreground-only command refuses catalog calls before validating supplied context", async () => {
  const catalog = fakeCatalog([
    candidate("sample.echo", { foregroundOnly: true }),
  ]);
  const reply = await runCli(catalog, [
    "catalog",
    "call",
    "--input",
    JSON.stringify({
      op: "sample.echo",
      context: {
        actor: { kind: "human", id: { value: "private-context-marker" } },
      },
    }),
  ]);
  expect(reply.envelope).toMatchObject({
    ok: false,
    error: { code: "UNAVAILABLE" },
  });
  expect(reply.stdout).not.toContain("private-context-marker");
  expect(catalog.calls).toHaveLength(0);
}, 30_000);

test("an exact nested command keeps its positional argument", async () => {
  const catalog = fakeCatalog([
    candidate("sample.send", { cli: "sample.message.send" }),
    candidate("sample.notify", { cli: "sample.message.send.now" }),
  ]);
  const reply = await runCli(catalog, ["sample", "message", "send", "now"]);
  expect(reply.envelope).toMatchObject({
    ok: true,
    op: "sample.send",
    result: { value: "now" },
  });
  expect(catalog.calls.map((call) => call.op)).toEqual(["sample.send"]);
}, 30_000);

test("help lists commands below an intermediate nested path", async () => {
  const catalog = fakeCatalog([
    candidate("sample.send", { cli: "sample.message.thread.send" }),
  ]);
  const reply = await runCli(catalog, [
    "sample",
    "message",
    "thread",
    "--help",
  ]);
  expect(reply.stdout).toContain("sample message thread send <value>");
  expect(catalog.calls).toHaveLength(0);
}, 30_000);
