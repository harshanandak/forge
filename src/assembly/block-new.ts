import { quoteArgument } from "../adapters/node-runtime/catalog.ts";
import { basename } from "node:path";
import { writeNewDirectoryFiles } from "../adapters/fs/index.ts";
import {
  isReservedPublisher,
  nounRefusal,
  parseBlockId,
  parseOperationName,
} from "../contract/naming.ts";
import { captureBlock } from "../core/catalog/index.ts";
import { refuse } from "../core/trust/index.ts";
import { checkBlockDocs } from "./block-docs.ts";
import { blockCapture } from "./capture.ts";

export interface BlockNewInput {
  readonly path: string;
  readonly id?: string;
  readonly operation?: string;
  readonly title?: string;
  readonly summary?: string;
}

export interface BlockNewResult {
  readonly path: string;
  readonly id: string;
  readonly operation: string;
  readonly digest: string;
  readonly files: readonly string[];
  readonly next: readonly string[];
}

const SLUG = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const MAX_SEG = 21;
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const INPUT_SCHEMA = `{"type":"object","required":["name"],"properties":{"name":{"type":"string","minLength":1}},"additionalProperties":false}\n`;
const OUTPUT_SCHEMA = `{"type":"object","required":["message"],"properties":{"message":{"type":"string"}},"additionalProperties":false}\n`;

function deriveSlug(pathValue: string): string {
  const leaf = basename(pathValue)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!SLUG.test(leaf))
    refuse(
      "INPUT_INVALID",
      `Cannot derive a valid block name from "${pathValue}"; pass id and operation explicitly`,
    );
  return leaf;
}

function defaultNoun(name: string): string {
  const trimmed = name.slice(0, MAX_SEG).replace(/-+$/g, "");
  if (trimmed.length < 2 || !SLUG.test(trimmed))
    refuse(
      "INPUT_INVALID",
      `Derived noun "${trimmed}" must be 2 to ${MAX_SEG} kebab-case characters; pass operation explicitly`,
    );
  return trimmed;
}

function buildFiles(
  id: string,
  operation: string,
  title: string,
  summary: string,
): Readonly<Record<string, string>> {
  return {
    "forge.block.json": json({
      schemaVersion: "forge.block/1",
      id,
      version: "0.1.0",
      authorAbi: "forge.author/v2",
      profile: "trusted-action/v2",
      entry: "index.cjs",
      docs: "docs.json",
      operations: {
        [operation]: {
          input: "input.schema.json",
          output: "output.schema.json",
          context: "stateless",
          timeoutMs: 1000,
          effects: [],
          idempotent: true,
          callers: ["human", "agent"],
          stability: "experimental",
        },
      },
    }),
    "input.schema.json": INPUT_SCHEMA,
    "output.schema.json": OUTPUT_SCHEMA,
    "docs.json": json({
      operations: {
        [operation]: {
          title,
          summary,
          description: summary,
          examples: [
            { input: { name: "World" }, output: { message: "Hello, World!" } },
          ],
        },
      },
    }),
    "index.cjs": `module.exports = {\n  ${JSON.stringify(operation)}: ({ input }) => ({ message: \`Hello, \${input.name}!\` }),\n};\n`,
  };
}

export function createBlockScaffold(
  root: string,
  input: BlockNewInput,
): BlockNewResult {
  if (
    !input.path ||
    input.path.includes("\0") ||
    input.path.split(/[\\/]/).includes("..")
  )
    refuse("INPUT_INVALID", "Target path must stay inside the project root");
  if (
    input.path
      .split(/[\\/]/)
      .some((part) =>
        /^(?:con|nul|prn|aux|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
      )
  )
    refuse(
      "INPUT_INVALID",
      "Target path contains a reserved Windows device name",
    );
  const id = input.id ?? `local/${deriveSlug(input.path)}`;
  const parsedId = parseBlockId(id);
  if (parsedId === undefined)
    refuse(
      "INPUT_INVALID",
      `Invalid block id "${id}"; expected <publisher>/<name>`,
    );
  if (isReservedPublisher(parsedId.publisher))
    refuse("NAME_RESERVED", `Publisher "${parsedId.publisher}" is reserved`);
  const operation = input.operation ?? `${defaultNoun(parsedId.name)}.run`;
  const parsedOp = parseOperationName(operation);
  if (
    parsedOp === undefined ||
    parsedOp.noun.length < 2 ||
    parsedOp.noun.length > MAX_SEG ||
    parsedOp.verb.length < 2 ||
    parsedOp.verb.length > MAX_SEG
  )
    refuse(
      "INPUT_INVALID",
      `Invalid operation name "${operation}"; expected <noun>.<verb> (2-${MAX_SEG} chars each)`,
    );
  const refused = nounRefusal(parsedOp.noun, parsedId.publisher, {
    firstPartyNouns: [],
  });
  if (refused !== undefined)
    refuse(refused.code, refused.message, {
      ...(refused.repair === undefined ? {} : { repair: refused.repair }),
    });
  const files = buildFiles(
    id,
    operation,
    input.title ?? `Run ${operation}`,
    input.summary ?? `Example handler for ${id}.`,
  );
  const written = writeNewDirectoryFiles(root, input.path, files);
  try {
    checkBlockDocs(files["docs.json"]!, [operation], "docs.json");
    const captured = captureBlock(written.directory, blockCapture);
    const displayPath = quoteArgument(`./${written.relativePath}`);
    return {
      path: written.relativePath,
      id,
      operation,
      digest: captured.digest,
      files: written.files,
      next: [
        `forge block dev ${displayPath}`,
        `forge block check ${displayPath}`,
      ],
    };
  } catch (error) {
    written.rollback();
    throw error;
  }
}
