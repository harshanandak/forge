import { expect, test } from "bun:test";
import { runCli } from "../../src/surface/cli.ts";
import { failure } from "../../src/surface/result.ts";
import { candidate, fakeCatalog } from "./fixtures/catalog.ts";

test("a declared value output prints JSON, suppresses null, and preserves failures", async () => {
  const entry = { ...candidate(), outputSchema: { "x-cli-output": "value" } };
  for (const result of [{ changed: true }, null]) {
    const answer = {
      ok: true as const,
      op: entry.op,
      status: "OK" as const,
      result,
      warnings: [],
    };
    const response = await runCli(fakeCatalog([entry], answer), [
      "sample",
      "echo",
      "hello",
    ]);
    expect(response.stdout).toBe(
      result === null ? "" : `${JSON.stringify(result)}\n`,
    );
    expect(response.exitCode).toBe(0);
    expect(response.envelope).toEqual(answer);
  }
  const response = await runCli(
    fakeCatalog([entry], failure("UNAVAILABLE", "read failed")),
    ["sample", "echo", "hello"],
  );
  expect(response.exitCode).toBe(1);
  const body: unknown = JSON.parse(response.stdout);
  expect(body).toMatchObject({ error: { message: "read failed" } });
}, 30_000);

test("pretty value output uses two-space JSON", async () => {
  const entry = {
    ...candidate(),
    outputSchema: {
      "x-cli-output": "pretty",
      type: "object" as const,
      properties: {
        role: { type: "string" as const },
        model: { type: "string" as const },
      },
    },
  };
  const result = {
    role: "build",
    model: "fixture-model",
  };
  const answer = {
    ok: true as const,
    op: entry.op,
    status: "OK" as const,
    result,
    warnings: [],
  };
  const response = await runCli(fakeCatalog([entry], answer), [
    "sample",
    "echo",
    "hello",
  ]);
  expect(response.stdout).toBe(
    `${JSON.stringify({ role: "build", model: "fixture-model" }, null, 2)}\n`,
  );
  expect(response.envelope).toEqual(answer);
}, 30_000);

test("a declared value output prints the common envelope with --json, including null and failures", async () => {
  const entry = { ...candidate(), outputSchema: { "x-cli-output": "value" } };
  for (const result of [{ changed: true }, null]) {
    const answer = {
      ok: true as const,
      op: entry.op,
      status: "OK" as const,
      result,
      warnings: [],
    };
    const response = await runCli(fakeCatalog([entry], answer), [
      "sample",
      "echo",
      "hello",
      "--json",
    ]);
    expect(response.stdout).toBe(`${JSON.stringify(answer)}\n`);
    expect(response.exitCode).toBe(0);
    expect(response.envelope).toEqual(answer);
  }
  const failed = failure("UNAVAILABLE", "read failed");
  const response = await runCli(fakeCatalog([entry], failed), [
    "sample",
    "echo",
    "hello",
    "--json",
  ]);
  expect(response.exitCode).toBe(1);
  const displayed = {
    ...failed,
    error: {
      ...failed.error,
      repair:
        "Run forge --help to list commands and find help for this operation.",
      disposition: { retry: "unsafe" as const },
    },
  };
  expect(response.stdout).toBe(`${JSON.stringify(displayed)}\n`);
  expect(response.envelope).toEqual(displayed);
}, 30_000);

test("pretty value output stays two-space JSON with --json", async () => {
  const entry = {
    ...candidate(),
    outputSchema: {
      "x-cli-output": "pretty",
      type: "object" as const,
      properties: {
        role: { type: "string" as const },
        model: { type: "string" as const },
      },
    },
  };
  const result = {
    role: "build",
    model: "fixture-model",
  };
  const answer = {
    ok: true as const,
    op: entry.op,
    status: "OK" as const,
    result,
    warnings: [],
  };
  const response = await runCli(fakeCatalog([entry], answer), [
    "sample",
    "echo",
    "hello",
    "--json",
  ]);
  expect(response.stdout).toBe(
    `${JSON.stringify({ role: "build", model: "fixture-model" }, null, 2)}\n`,
  );
  expect(response.exitCode).toBe(0);
  expect(response.envelope).toEqual(answer);
}, 30_000);
