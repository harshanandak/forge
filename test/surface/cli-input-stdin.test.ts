import { expect, test } from "bun:test";
import { Readable, Writable } from "node:stream";
import { runCommand } from "../../src/surface/command.ts";
import { INPUT_STDIN_MAX_BYTES } from "../../src/surface/stdin-input.ts";
import { candidate, fakeCatalog } from "./fixtures/catalog.ts";

async function command(argv: readonly string[], stdin: string) {
  const catalog = fakeCatalog();
  const chunks: Buffer[] = [];
  const output = new Writable({
    write(chunk: Buffer | string, _encoding, done) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      done();
    },
  });
  const exitCode = await runCommand([...argv], {
    catalog,
    version: "test",
    input: Readable.from([stdin]),
    output,
  });
  return {
    catalog,
    exitCode,
    stdout: Buffer.concat(chunks).toString("utf8"),
  };
}

for (const flag of [["--input", "-"], ["--input=-"]] as const) {
  test(`CLI reads one JSON input value from stdin with ${flag.join(" ")}`, async () => {
    const result = await command(
      ["sample.echo", ...flag],
      '{"value":"from stdin"}',
    );
    expect(result.exitCode).toBe(0);
    expect(result.catalog.calls).toHaveLength(1);
    expect(result.catalog.calls[0]?.input).toEqual({ value: "from stdin" });
  }, 30_000);
}

test("CLI keeps inline JSON input and per-field flags working", async () => {
  const inline = await command(
    ["sample.echo", "--input", '{"value":"inline"}'],
    "",
  );
  expect(inline.exitCode).toBe(0);
  expect(inline.catalog.calls[0]?.input).toEqual({ value: "inline" });

  const fields = await command(
    ["sample.echo", "--value", "fields", "--count", "2"],
    "",
  );
  expect(fields.exitCode).toBe(0);
  expect(fields.catalog.calls[0]?.input).toEqual({ value: "fields", count: 2 });
}, 30_000);

test("CLI refuses stdin beyond the shared input byte limit", async () => {
  const result = await command(
    ["sample.echo", "--input", "-"],
    " ".repeat(INPUT_STDIN_MAX_BYTES + 1),
  );
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    ok: false,
    error: {
      code: "LIMIT_EXCEEDED",
      message: `CLI input stdin exceeds ${INPUT_STDIN_MAX_BYTES} bytes.`,
    },
  });
  expect(result.catalog.calls).toHaveLength(0);
}, 30_000);

test("CLI rejects invalid JSON from stdin", async () => {
  const result = await command(
    ["sample.echo", "--input", "-"],
    "{query:probe}",
  );
  expect(result.exitCode).toBe(6);
  expect(JSON.parse(result.stdout)).toMatchObject({
    ok: false,
    error: { code: "INPUT_INVALID", message: "Expected valid JSON." },
  });
  expect(result.catalog.calls).toHaveLength(0);
}, 30_000);
