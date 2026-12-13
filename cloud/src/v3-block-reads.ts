import { isObject } from "../../src/core/config/pointer.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { fail, MAX_SHOW_RESPONSE_BYTES } from "./issue-read.ts";
import { MAX_SCAN_ROWS } from "./issue-list.ts";
import {
  blockIdValid,
  blockSlotValid,
  blockVersionValid,
  compareVersions,
  type BlockValue,
} from "./v3-block.ts";
import * as store from "./v3-store.ts";

function registry(db: SqlDatabase, image: store.V3Image): BlockValue[] {
  const out: BlockValue[] = [];
  for (const key of image.entries.block.keys()) {
    const value = store.readV3Value(db, image, "block", key);
    if (value === undefined || !isObject(value) || !blockSlotValid(key, value))
      throw store.unavailable();
    out.push(value as unknown as BlockValue);
  }
  if (out.length > MAX_SCAN_ROWS)
    throw fail("UNAVAILABLE", "Block registry is over its read budget");
  return out.sort(
    (a, b) => a.id.localeCompare(b.id) || compareVersions(a.version, b.version),
  );
}

function latestOf(
  blocks: readonly BlockValue[],
  id: string,
): BlockValue | undefined {
  let latest: BlockValue | undefined;
  for (const block of blocks) {
    if (block.id !== id) continue;
    if (
      latest === undefined ||
      compareVersions(block.version, latest.version) > 0
    )
      latest = block;
  }
  return latest;
}

function findBlock(
  blocks: readonly BlockValue[],
  id: string,
  version?: string,
): BlockValue | undefined {
  if (version !== undefined)
    return blocks.find((block) => block.id === id && block.version === version);
  return latestOf(blocks, id);
}

export function listV3Blocks(
  db: SqlDatabase,
  image: store.V3Image,
  input: unknown,
) {
  if (!isObject(input) || Object.keys(input).length !== 0)
    throw fail("INPUT_INVALID", "Invalid block list input");
  const blocks = registry(db, image);
  const result = {
    blocks: blocks.map((block) => ({
      ...block,
      latest: latestOf(blocks, block.id)?.version === block.version,
    })),
    truncated: false,
  };
  if (
    new TextEncoder().encode(JSON.stringify(result)).length >
    MAX_SHOW_RESPONSE_BYTES
  )
    throw fail("UNAVAILABLE", "Block list is over its read budget");
  return result;
}

export function showV3Block(
  db: SqlDatabase,
  image: store.V3Image,
  input: unknown,
) {
  if (
    !isObject(input) ||
    Object.keys(input).some((key) => !["id", "version"].includes(key)) ||
    !blockIdValid(input.id) ||
    (input.version !== undefined && !blockVersionValid(input.version))
  )
    throw fail(
      "INPUT_INVALID",
      "input must be { id, version? } with a valid block id",
    );
  const block = findBlock(
    registry(db, image),
    input.id,
    input.version as string | undefined,
  );
  if (block === undefined) throw fail("NOT_FOUND", "Block was not found");
  return block;
}

export function invokeV3Block(
  db: SqlDatabase,
  image: store.V3Image,
  input: unknown,
) {
  if (
    !isObject(input) ||
    Object.keys(input).some(
      (key) => !["id", "version", "operation", "args"].includes(key),
    ) ||
    !blockIdValid(input.id) ||
    (input.version !== undefined && !blockVersionValid(input.version)) ||
    typeof input.operation !== "string" ||
    input.operation.length < 1 ||
    input.operation.length > 128 ||
    (input.args !== undefined && !isObject(input.args))
  )
    throw fail(
      "INPUT_INVALID",
      "input must be { id, version?, operation, args? }",
    );
  const block = findBlock(
    registry(db, image),
    input.id,
    input.version as string | undefined,
  );
  if (block === undefined) throw fail("NOT_FOUND", "Block was not found");
  if (!block.operations.some((operation) => operation.name === input.operation))
    throw fail("NOT_FOUND", `Block operation ${input.operation} was not found`);
  throw fail(
    "CUSTOM_BLOCK_LOCAL_ONLY",
    `Block ${block.id}@${block.version} operation ${input.operation as string} runs locally with the block installed; the cloud registry holds its manifest (digest ${block.digest}) but does not execute it`,
  );
}
