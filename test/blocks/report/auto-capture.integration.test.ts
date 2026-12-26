import { expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runCli } from "../../../src/surface/cli.ts";
import { dispatch } from "../../../src/surface/dispatch.ts";
import { failure } from "../../../src/surface/result.ts";
import { candidate, fakeCatalog } from "../../surface/fixtures/catalog.ts";
import { reportFixture, withDeviceReportState } from "./fixtures.ts";
import { namespace } from "./probes.ts";

setDefaultTimeout(30_000);

const plantedValue = "OpaqueCaptureFixtureValue";
const internalMessage = `Synthetic failure token=${plantedValue}`;
const internalOp = "sample.echo";
const internalSummary = `INTERNAL ${internalOp}: Synthetic failure [redacted]`;

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function fingerprint(
  op: string,
  code: string,
  kind: "bug" | "missing",
  message: string,
): string {
  return `fp1:${sha256(JSON.stringify(["fp1", op, code, kind, message]))}`;
}

async function reportRows(device: string) {
  return withDeviceReportState(device, async (state) => {
    const owner = await state.open(false);
    return owner?.list(namespace) ?? [];
  });
}

async function reportEvents(device: string) {
  return withDeviceReportState(device, async (state) => {
    const owner = await state.open(false);
    return owner?.events(namespace) ?? [];
  });
}

function internalCatalog() {
  const answer = failure("INTERNAL", internalMessage);
  return { answer, catalog: fakeCatalog([candidate()], answer) };
}

function unsafeAnswer(answer: ReturnType<typeof failure>) {
  return {
    ...answer,
    error: { ...answer.error, disposition: { retry: "unsafe" as const } },
  };
}

test("auto-capture-internal-error-preserves-result-and-exit", async () => {
  using f = reportFixture();
  mkdirSync(f.device, { recursive: true });
  const { answer, catalog } = internalCatalog();
  const expected = unsafeAnswer(answer);
  await f.withAssembly(async ({ options }) => {
    const response = await runCli(catalog, [internalOp, "x"], options);
    expect(response.envelope).toEqual(expected);
    expect(response.stdout).toBe(`${JSON.stringify(expected)}\n`);
    expect(response.exitCode).toBe(1);
  });
  const key = fingerprint(internalOp, "INTERNAL", "bug", internalSummary);
  const rows = await reportRows(f.device);
  expect(rows.map((row) => row.key)).toEqual([key]);
  expect(rows[0]?.value).toMatchObject({
    fingerprint: key,
    kind: "bug",
    op: internalOp,
    code: "INTERNAL",
    summary: internalSummary,
    count: 1,
  });
  expect(JSON.stringify(rows[0]?.value)).not.toContain(plantedValue);
});

test("auto-capture-refusal-records-nothing", async () => {
  using f = reportFixture();
  const answer = failure("INPUT_INVALID", "Synthetic input refusal");
  await f.withAssembly(async ({ options }) => {
    const response = await runCli(
      fakeCatalog([candidate()], answer),
      [internalOp, "x"],
      options,
    );
    expect(response.envelope).toEqual(unsafeAnswer(answer));
    expect(response.exitCode).toBe(6);
  });
  expect(await reportRows(f.device)).toEqual([]);
});

test("unknown-command-records-missing", async () => {
  using f = reportFixture();
  mkdirSync(f.device, { recursive: true });
  const op = "config.unknown";
  await f.withAssembly(async ({ assembly, options }) => {
    const result = await dispatch(assembly.catalog, op, {}, options);
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: "UNKNOWN_COMMAND",
        message: "Unknown config command",
      },
    });
  });
  const summary = "Unknown config command";
  const key = fingerprint("unknown", "UNKNOWN_COMMAND", "missing", summary);
  const rows = await reportRows(f.device);
  expect(rows.map((row) => row.key)).toEqual([key]);
  expect(rows[0]?.value).toMatchObject({
    fingerprint: key,
    kind: "missing",
    op: "unknown",
    code: "UNKNOWN_COMMAND",
    summary,
    count: 1,
  });
});

test("readonly-unknown-command-not-captured", async () => {
  using f = reportFixture();
  await f.withAssembly(async ({ assembly, options }) => {
    const result = await dispatch(
      assembly.catalog,
      "block.add",
      { path: "./missing" },
      { ...options, readOnly: true },
    );
    expect(result).toMatchObject({
      ok: false,
      error: { code: "UNKNOWN_COMMAND" },
    });
  });
  expect(await reportRows(f.device)).toEqual([]);
});

test("cli-direct-unknown-records-missing-once", async () => {
  using f = reportFixture();
  mkdirSync(f.device, { recursive: true });
  const aliased = candidate(internalOp, { cli: "sample.say" });
  await f.withAssembly(async ({ options }) => {
    const response = await runCli(
      fakeCatalog([aliased]),
      [internalOp],
      options,
    );
    expect(response.envelope).toMatchObject({
      ok: false,
      error: {
        code: "UNKNOWN_COMMAND",
        message: `Unknown operation: ${internalOp}`,
      },
    });
    expect(response.exitCode).toBe(3);
  });
  const summary = `Unknown operation: ${internalOp}`;
  const key = fingerprint(internalOp, "UNKNOWN_COMMAND", "missing", summary);
  const rows = await reportRows(f.device);
  expect(rows.map((row) => row.key)).toEqual([key]);
  expect(rows[0]).toMatchObject({ revision: 1 });
  expect(rows[0]?.value).toMatchObject({ count: 1, summary });
  expect(await reportEvents(f.device)).toHaveLength(1);
});

test("capture-failure-never-recurses", async () => {
  using f = reportFixture();
  await f.withAssembly(async ({ assembly, options }) => {
    const result = await dispatch(
      assembly.catalog,
      "report.missing",
      {},
      options,
    );
    expect(result).toMatchObject({
      ok: false,
      error: { code: "UNKNOWN_COMMAND" },
    });
  });
  expect(await reportRows(f.device)).toEqual([]);
  mkdirSync(join(f.device, "records.sqlite"), { recursive: true });
  const { answer, catalog } = internalCatalog();
  await f.withAssembly(async ({ options }) => {
    const response = await runCli(catalog, [internalOp, "x"], options);
    expect(response.envelope).toEqual(unsafeAnswer(answer));
    expect(response.exitCode).toBe(1);
  });
});

test("rate-cap-persists-across-processes", async () => {
  using f = reportFixture();
  mkdirSync(f.device, { recursive: true });
  const child = join(f.root, "capture-child.mjs");
  const assemblyUrl = pathToFileURL(
    resolve(import.meta.dirname, "../../../dist/src/assembly/index.js"),
  ).href;
  const cliUrl = pathToFileURL(
    resolve(import.meta.dirname, "../../../dist/src/surface/cli.js"),
  ).href;
  writeFileSync(
    child,
    `import { createAssembly, localCall } from ${JSON.stringify(assemblyUrl)};
import { runCli } from ${JSON.stringify(cliUrl)};
const [root, deviceRoot, home] = process.argv.slice(2);
const answer = {
  ok: false,
  op: "sample.echo",
  status: "FAIL",
  error: { code: "INTERNAL", message: "Rate cap fixture failure", retry: "never" },
  warnings: [],
};
const entry = {
  op: "sample.echo",
  admitted: true,
  declaration: {
    input: "input.json",
    output: "output.json",
    context: "stateless",
    effects: [],
    idempotent: true,
    callers: ["human", "agent"],
    stability: "stable",
    args: ["value"],
  },
  docs: { title: "sample", summary: "sample" },
  inputSchema: {
    type: "object",
    properties: { value: { type: "string" } },
    required: ["value"],
    additionalProperties: false,
  },
};
const catalog = {
  list: () => [entry],
  invoke: () => Promise.resolve(answer),
};
const assembly = await createAssembly({
  root,
  deviceRoot,
  providers: { env: { HOME: home, USERPROFILE: home } },
});
try {
  const response = await runCli(catalog, ["sample.echo", "x"], localCall(assembly));
  if (response.exitCode !== 1) throw new Error("capture child exit changed");
} finally {
  await assembly.close();
}
`,
  );
  const runtime = process.execPath;
  for (let run = 0; run < 2; run += 1) {
    const result = spawnSync(runtime, [child, f.root, f.device, f.home], {
      encoding: "utf8",
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
  }
  const summary = `INTERNAL ${internalOp}: Rate cap fixture failure`;
  const key = fingerprint(internalOp, "INTERNAL", "bug", summary);
  const rows = await reportRows(f.device);
  expect(rows.map((row) => row.key)).toEqual([key]);
  expect(rows[0]).toMatchObject({ revision: 1 });
  expect(rows[0]?.value).toMatchObject({ count: 1, summary });
  expect(await reportEvents(f.device)).toHaveLength(1);
});

test("unknown_op_with_secret_shape_is_stored_as_unknown", async () => {
  using f = reportFixture();
  mkdirSync(f.device, { recursive: true });
  const op = "sk-abcdefghijklmnop.missing";
  await f.withAssembly(async ({ assembly, options }) => {
    const result = await dispatch(assembly.catalog, op, {}, options);
    expect(result).toMatchObject({
      ok: false,
      error: { code: "UNKNOWN_COMMAND" },
    });
  });
  const rows = await reportRows(f.device);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.value).toMatchObject({
    op: "unknown",
    code: "UNKNOWN_COMMAND",
    kind: "missing",
  });
  expect(JSON.stringify(rows[0]?.value)).not.toContain("sk-abcdefghijklmnop");
});

test("unknown_noun_with_flag_value_is_not_stored", async () => {
  using f = reportFixture();
  mkdirSync(f.device, { recursive: true });
  await f.withAssembly(async ({ options }) => {
    const response = await runCli(
      fakeCatalog([candidate()]),
      ["--password", "hunter2"],
      options,
    );
    expect(response.envelope).toMatchObject({
      ok: false,
      error: { code: "UNKNOWN_COMMAND" },
    });
  });
  const rows = await reportRows(f.device);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.value).toMatchObject({
    op: "unknown",
    code: "UNKNOWN_COMMAND",
    kind: "missing",
    summary: "Unknown command",
  });
  expect(rows[0]?.key).toBe(
    fingerprint("unknown", "UNKNOWN_COMMAND", "missing", "Unknown command"),
  );
  expect(JSON.stringify(rows[0])).not.toContain("hunter2");
});

test("unknown_noun_typed_word_is_not_stored", async () => {
  using f = reportFixture();
  mkdirSync(f.device, { recursive: true });
  await f.withAssembly(async ({ options }) => {
    const response = await runCli(
      fakeCatalog([candidate()]),
      ["login", "mypassword"],
      options,
    );
    expect(response.envelope).toMatchObject({
      ok: false,
      error: { code: "UNKNOWN_COMMAND" },
    });
  });
  const rows = await reportRows(f.device);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.value).toMatchObject({
    op: "unknown",
    code: "UNKNOWN_COMMAND",
    kind: "missing",
    summary: "Unknown command",
  });
  expect(rows[0]?.key).toBe(
    fingerprint("unknown", "UNKNOWN_COMMAND", "missing", "Unknown command"),
  );
  expect(JSON.stringify(rows[0])).not.toContain("mypassword");
});

test("oversized_unknown_op_is_capped", async () => {
  using f = reportFixture();
  mkdirSync(f.device, { recursive: true });
  const op = `${"a".repeat(48_000)}.missing`;
  await f.withAssembly(async ({ assembly, options }) => {
    const result = await dispatch(assembly.catalog, op, {}, options);
    expect(result).toMatchObject({
      ok: false,
      error: { code: "UNKNOWN_COMMAND" },
    });
  });
  const rows = await reportRows(f.device);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.value).toMatchObject({
    op: "unknown",
    code: "UNKNOWN_COMMAND",
    kind: "missing",
  });
  const summary = (rows[0]?.value as { summary?: unknown })?.summary;
  expect(typeof summary).toBe("string");
  expect(String(summary).length).toBeLessThanOrEqual(4096);
});

test("caller_policy_refusal_records_nothing", async () => {
  using f = reportFixture();
  mkdirSync(f.device, { recursive: true });
  const catalog = fakeCatalog([
    candidate("sample.echo", { callers: ["human"] }),
  ]);
  await f.withAssembly(async ({ options }) => {
    const result = await dispatch(
      catalog,
      "sample.echo",
      { value: "x" },
      { ...options, caller: "agent" },
    );
    expect(result).toMatchObject({
      ok: false,
      error: { code: "UNKNOWN_COMMAND" },
    });
  });
  expect(await reportRows(f.device)).toEqual([]);
});

test("disabled_report_block_unknown_report_op_not_captured", async () => {
  using f = reportFixture();
  mkdirSync(f.device, { recursive: true });
  await f.withAssembly(async ({ options }) => {
    const result = await dispatch(
      fakeCatalog([candidate()]),
      "report.missing",
      {},
      options,
    );
    expect(result).toMatchObject({
      ok: false,
      error: { code: "UNKNOWN_COMMAND" },
    });
  });
  expect(await reportRows(f.device)).toEqual([]);
});

test("oversized_message_stores_generic_text", async () => {
  using f = reportFixture();
  mkdirSync(f.device, { recursive: true });
  const answer = failure("INTERNAL", `hunter2 ${"p".repeat(4100)}`);
  await f.withAssembly(async ({ options }) => {
    const response = await runCli(
      fakeCatalog([candidate()], answer),
      ["sample.echo", "x"],
      options,
    );
    expect(response.exitCode).toBe(1);
  });
  const rows = await reportRows(f.device);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.value).toMatchObject({
    summary: "INTERNAL sample.echo: message too long",
  });
  expect(rows[0]?.key).toBe(
    fingerprint(
      "sample.echo",
      "INTERNAL",
      "bug",
      "INTERNAL sample.echo: message too long",
    ),
  );
  expect(JSON.stringify(rows[0])).not.toContain("hunter2");
});

test("oversized_angle_message_is_fast_and_generic", async () => {
  using f = reportFixture();
  mkdirSync(f.device, { recursive: true });
  const answer = failure("INTERNAL", "<a".repeat(50_000));
  await f.withAssembly(async ({ options }) => {
    const started = Date.now();
    const response = await runCli(
      fakeCatalog([candidate()], answer),
      ["sample.echo", "x"],
      options,
    );
    expect(response.exitCode).toBe(1);
    expect(Date.now() - started).toBeLessThan(1000);
  });
  const rows = await reportRows(f.device);
  expect(rows[0]?.value).toMatchObject({
    summary: "INTERNAL sample.echo: message too long",
  });
});

test("capture_under_held_writer_lock_adds_no_wait", async () => {
  using f = reportFixture();
  mkdirSync(f.device, { recursive: true });
  await withDeviceReportState(f.device, async (state) => {
    await state.open(true);
  });
  const holderPath = join(f.root, "hold-lock.mjs");
  writeFileSync(
    holderPath,
    [
      'const spec = "Bun" in globalThis ? "bun:sqlite" : "node:sqlite";',
      "const { DatabaseSync, Database } = await import(spec);",
      "const db = new (DatabaseSync ?? Database)(process.argv[2]);",
      "const view = new Int32Array(new SharedArrayBuffer(4));",
      "const hold = () => {",
      '  db.exec("CREATE TABLE IF NOT EXISTS hold_lock (x INTEGER)");',
      '  process.stdout.write("ready\\n");',
      "  for (;;) Atomics.wait(view, 0, 0, 1000);",
      "};",
      'if ("Bun" in globalThis) db.transaction(hold)();',
      "else {",
      '  db.exec("BEGIN IMMEDIATE");',
      '  db.exec("CREATE TABLE IF NOT EXISTS hold_lock (x INTEGER)");',
      '  process.stdout.write("ready\\n");',
      "  for (;;) Atomics.wait(view, 0, 0, 1000);",
      "}",
    ].join("\n"),
  );
  const holder = spawn(
    process.execPath,
    [holderPath, join(f.device, "records.sqlite")],
    { windowsHide: true },
  );
  const { answer, catalog } = internalCatalog();
  try {
    await new Promise<void>((resolveReady, rejectReady) => {
      holder.stdout?.once("data", () => resolveReady());
      holder.once("error", rejectReady);
      holder.once("close", () =>
        rejectReady(
          new Error(
            `lock holder closed (${holder.signalCode ?? holder.exitCode})`,
          ),
        ),
      );
    });
    await f.withAssembly(async ({ options }) => {
      const started = Date.now();
      const response = await runCli(catalog, [internalOp, "x"], options);
      expect(response.envelope).toEqual(unsafeAnswer(answer));
      expect(response.exitCode).toBe(1);
      expect(Date.now() - started).toBeLessThan(1500);
    });
  } finally {
    holder.kill();
    await new Promise<void>((resolveExit) => {
      if (holder.exitCode !== null || holder.signalCode !== null) resolveExit();
      else holder.once("close", () => resolveExit());
    });
  }
  expect(await reportRows(f.device)).toEqual([]);
});

test("cached_entry_keeps_first_busy_timeout", async () => {
  using f = reportFixture();
  mkdirSync(f.device, { recursive: true });
  await withDeviceReportState(f.device, async (state) => {
    const first = await state.open(true, undefined, true, 0);
    const second = await state.open(true, undefined, true, 5000);
    expect(second).toBe(first);
  });
});
