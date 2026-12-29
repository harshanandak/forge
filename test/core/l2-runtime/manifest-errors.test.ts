import { expect, setDefaultTimeout, test } from "bun:test";
import { BlockCatalog } from "../../../src/core/runtime/catalog.ts";
import { TrustStore } from "../../../src/core/trust/index.ts";
import { runCli } from "../../../src/surface/cli.ts";
import { captureBlock } from "../../../src/core/catalog/index.ts";
import { DEFAULT_PARSE_LIMITS } from "../../../src/contract/untrusted.ts";
import { ForgeFailure } from "../../../src/contract/failure.ts";
import { fixture } from "../../contract/lib/fixtures.ts";
import type { BlockManifest } from "../../../src/generated/types.ts";

setDefaultTimeout(30_000);

for (const second of [
  { slot: "tracker", interface: "forge.tracker@1" },
  { slot: "tracker", interface: "forge.state@1", optional: true },
]) {
  test(`capture refuses duplicate slot names for ${second.interface}`, () => {
    const manifest = fixture("blocks/semver/forge.block.json") as BlockManifest;
    const bytes = new TextEncoder();
    const files = new Map([
      [
        "block.json",
        JSON.stringify({
          ...manifest,
          requires: [{ slot: "tracker", interface: "forge.tracker@1" }, second],
        }),
      ],
      [manifest.entry!, "module.exports = {};"],
      [manifest.docs, "{}"],
      [manifest.configSchema!, "{}"],
      ...Object.values(manifest.operations).flatMap(
        (op): [string, string][] => [
          [op.input, "{}"],
          [op.output, "{}"],
        ],
      ),
    ]);
    let failure: unknown;
    try {
      captureBlock("./sample", {
        open: () => ({
          ownership: "borrowed",
          value: {
            manifestPath: "forge.block.json",
            read: (name) => {
              const text = files.get(name);
              if (text === undefined)
                throw new Error(`missing fixture ${name}`);
              return bytes.encode(text);
            },
          },
        }),
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(ForgeFailure);
    if (!(failure instanceof ForgeFailure)) throw new Error("expected refusal");
    expect(failure.error.code).toBe("INPUT_INVALID");
    expect(failure.error.message).toContain(
      "Invalid input for block manifest ./sample/forge.block.json",
    );
    expect(failure.error.observed).toMatchObject({
      problems: [{ pointer: "/requires/1/slot" }],
    });
    expect(failure.error.message).toContain("tracker");
  });
}

for (const [verb, operations, received, observed] of [
  ["check", 42, "42", "42"],
  ["add", 42, "42", "42"],
  ["check", "oops", '"oops"', "[redacted]"],
] as const) {
  test(`block ${verb} reports every manifest field and received ${received} using input diagnostics`, async () => {
    const catalog = new BlockCatalog(
      {
        open: () => ({
          ownership: "borrowed",
          value: {
            manifestPath: "forge.block.json",
            read: () =>
              new TextEncoder().encode(
                JSON.stringify({
                  schemaVersion: "forge.block/1",
                  id: "example.org/hello",
                  version: "1.0.0",
                  authorAbi: "forge.author/v2",
                  profile: "trusted-action/v2",
                  entyr: "index.cjs",
                  operations,
                  docs: "docs.json",
                }),
              ),
          },
        }),
      },
      new TrustStore(),
    );
    const result = await runCli(catalog, ["block", verb, "./hello"], {
      caller: "human",
      context: { device: { id: "local" } },
    });
    expect(result.exitCode).toBe(6);
    expect(result.envelope.ok).toBe(false);
    if (result.envelope.ok) throw new Error("expected refusal");
    expect(result.envelope.error.message).toBe(
      `Invalid input for block manifest ./hello/forge.block.json:\nentry is required\nUnknown field "entyr"; did you mean "entry"?\noperations must be object; received ${received}`,
    );
    expect(result.envelope.error.observed).toMatchObject({
      problems: [
        { pointer: "/entry", problem: "missing required" },
        { pointer: "/entyr", suggestion: "entry" },
        { pointer: "/operations", problem: "wrong type", received: observed },
      ],
    });
    expect(catalog.list()).toEqual([]);
  });
}

function captureFiles(files: ReadonlyMap<string, string>) {
  const bytes = new TextEncoder();
  return {
    open: () => ({
      ownership: "borrowed" as const,
      value: {
        manifestPath: "forge.block.json",
        read: (name: string) => {
          const text = files.get(name);
          if (text === undefined) throw new Error(`missing fixture ${name}`);
          return bytes.encode(text);
        },
      },
    }),
  };
}

function deepSchema(depth: number): string {
  let node = '{"type":"string"}';
  for (let i = 0; i < depth; i += 1)
    node = `{"type":"object","properties":{"a":${node}}}`;
  return node;
}

for (const viaRef of [false, true]) {
  const kind = viaRef ? "referenced by $ref" : "declared directly";
  test(`capture enforces maxDepth on an extensionless schema ${kind}`, () => {
    const manifest = fixture("blocks/semver/forge.block.json") as BlockManifest;
    const ops = Object.values(manifest.operations);
    const firstOp = ops[0]!;
    const schemaFiles = new Map<string, string>();
    const inputPath = viaRef ? "schemas/input.json" : "schemas/input-raw";
    const refPath = "schemas/shared-raw";
    const deep = deepSchema(DEFAULT_PARSE_LIMITS.maxDepth + 1);
    if (viaRef) {
      schemaFiles.set(inputPath, '{"$ref":"./shared-raw"}');
      schemaFiles.set(refPath, deep);
    } else {
      schemaFiles.set(inputPath, deep);
    }
    const files = new Map<string, string>([
      [
        "block.json",
        JSON.stringify({
          ...manifest,
          files: viaRef
            ? [...(manifest.files ?? []), refPath]
            : (manifest.files ?? []),
          operations: {
            ...manifest.operations,
            [Object.keys(manifest.operations)[0]!]: {
              ...firstOp,
              input: inputPath,
            },
          },
        }),
      ],
      [manifest.entry!, "module.exports = {};"],
      [manifest.docs, "{}"],
      [manifest.configSchema!, "{}"],
      ...ops.flatMap((op): [string, string][] => [
        [op.input, "{}"],
        [op.output, "{}"],
      ]),
      ...schemaFiles,
    ]);
    let failure: unknown;
    try {
      captureBlock("./sample", captureFiles(files));
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(ForgeFailure);
    if (!(failure instanceof ForgeFailure)) throw new Error("expected refusal");
    expect(failure.error.code).toBe("LIMIT_EXCEEDED");
  });

  test(`capture enforces maxBytes on an extensionless schema ${kind}`, () => {
    const manifest = fixture("blocks/semver/forge.block.json") as BlockManifest;
    const ops = Object.values(manifest.operations);
    const firstOp = ops[0]!;
    const inputPath = viaRef ? "schemas/input.json" : "schemas/input-raw";
    const refPath = "schemas/shared-raw";
    const describedBy = (length: number): string =>
      JSON.stringify({ type: "object", description: "x".repeat(length) });
    const filesWith = (schema: string): Map<string, string> =>
      new Map([
        [
          "block.json",
          JSON.stringify({
            ...manifest,
            files: viaRef
              ? [...(manifest.files ?? []), refPath]
              : (manifest.files ?? []),
            operations: {
              ...manifest.operations,
              [Object.keys(manifest.operations)[0]!]: {
                ...firstOp,
                input: inputPath,
              },
            },
          }),
        ],
        [manifest.entry!, "module.exports = {};"],
        [manifest.docs, "{}"],
        [manifest.configSchema!, "{}"],
        ...ops.flatMap((op): [string, string][] => [
          [op.input, "{}"],
          [op.output, "{}"],
        ]),
        ...(viaRef
          ? ([
              [inputPath, '{"$ref":"./shared-raw"}'],
              [refPath, schema],
            ] as [string, string][])
          : ([[inputPath, schema]] as [string, string][])),
      ]);
    const capture = (schema: string) =>
      captureBlock("./sample", captureFiles(filesWith(schema)), {
        maxBytes: 4_194_304,
        parse: { ...DEFAULT_PARSE_LIMITS, maxBytes: 1024 },
      });
    expect(capture(describedBy(10)).manifest.id).toBe(manifest.id);
    let failure: unknown;
    try {
      capture(describedBy(2000));
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(ForgeFailure);
    if (!(failure instanceof ForgeFailure)) throw new Error("expected refusal");
    expect(failure.error.code).toBe("LIMIT_EXCEEDED");
  });
}
