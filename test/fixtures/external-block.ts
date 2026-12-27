import {
  captureBlock,
  type CapturedBlock,
  type FileCapturePort,
} from "../../src/core/catalog/index.ts";

export const externalOperation = {
  input: "input.json",
  output: "output.json",
  context: "stateless",
  timeoutMs: 10_000,
  effects: ["external:process"],
  idempotent: true,
  callers: ["human", "agent"],
  stability: "experimental",
} as const;

export const externalManifest = {
  schemaVersion: "forge.block/1",
  id: "org.example/greeter",
  version: "1.0.0",
  profile: "external-process/v1",
  external: {
    protocol: "mcp-stdio",
    program: "server.mjs",
    tools: { "greeter.hello": "say_hello" },
  },
  docs: "docs.json",
  operations: { "greeter.hello": externalOperation },
} as const;

export const externalSchemas = {
  "input.json": {
    type: "object",
    properties: { name: { type: "string" } },
    required: ["name"],
  },
  "output.json": {
    type: "object",
    properties: { message: { type: "string" } },
    required: ["message"],
  },
} as const;

export function memoryFiles(files: Record<string, string>): FileCapturePort {
  return {
    open: () => ({
      ownership: "borrowed",
      value: {
        manifestPath: "forge.block.json",
        read(name) {
          const text = files[name];
          if (text === undefined) throw new Error(`missing file ${name}`);
          return new TextEncoder().encode(text);
        },
      },
    }),
  };
}

export function externalFiles(
  manifest: unknown = externalManifest,
  program = "throw new Error('evaluated inside Forge')",
): Record<string, string> {
  return {
    "block.json": JSON.stringify(manifest),
    "server.mjs": program,
    "docs.json": JSON.stringify({
      operations: {
        "greeter.hello": { title: "Greet", summary: "Greet someone." },
      },
    }),
    ...Object.fromEntries(
      Object.entries(externalSchemas).map(([name, schema]) => [
        name,
        JSON.stringify(schema),
      ]),
    ),
  };
}

export function captureExternal(
  manifest?: unknown,
  program?: string,
): CapturedBlock {
  return captureBlock("./block", memoryFiles(externalFiles(manifest, program)));
}
