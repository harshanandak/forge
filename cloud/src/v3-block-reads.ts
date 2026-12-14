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
    out.push(value);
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
  if (
    !isObject(input) ||
    Object.keys(input).some((key) => !["after", "limit"].includes(key))
  )
    throw fail("INPUT_INVALID", "Invalid block list input");
  const limit = input.limit === undefined ? 100 : input.limit;
  if (
    typeof limit !== "number" ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100
  )
    throw fail("INPUT_INVALID", "Invalid block list input");
  let after: { readonly id: string; readonly version: string } | undefined;
  if (input.after !== undefined) {
    if (typeof input.after !== "string" || input.after.length > 256)
      throw fail("INPUT_INVALID", "Invalid block list input");
    const cut = input.after.lastIndexOf("@");
    const id = cut < 0 ? "" : input.after.slice(0, cut);
    const version = cut < 0 ? "" : input.after.slice(cut + 1);
    if (!blockIdValid(id) || !blockVersionValid(version))
      throw fail("INPUT_INVALID", "Invalid block list input");
    after = { id, version };
  }
  const all = registry(db, image);
  const blocks = all.filter(
    (block) =>
      after === undefined ||
      block.id > after.id ||
      (block.id === after.id &&
        compareVersions(block.version, after.version) > 0),
  );
  const page: (BlockValue & { readonly latest: boolean })[] = [];
  let bytes = 64;
  let truncated = false;
  for (const block of blocks) {
    if (page.length >= limit) {
      truncated = true;
      break;
    }
    const entry = {
      ...block,
      latest: latestOf(all, block.id)?.version === block.version,
    };
    const size = new TextEncoder().encode(JSON.stringify(entry)).length + 1;
    if (page.length > 0 && bytes + size > MAX_SHOW_RESPONSE_BYTES - 4096) {
      truncated = true;
      break;
    }
    page.push(entry);
    bytes += size;
  }
  const last = page.at(-1);
  const result = {
    blocks: page,
    truncated,
    ...(truncated && last ? { next: `${last.id}@${last.version}` } : {}),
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
  const block = findBlock(registry(db, image), input.id, input.version);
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
  const block = findBlock(registry(db, image), input.id, input.version);
  if (block === undefined) throw fail("NOT_FOUND", "Block was not found");
  if (!block.operations.some((operation) => operation.name === input.operation))
    throw fail("NOT_FOUND", `Block operation ${input.operation} was not found`);
  throw fail(
    "CUSTOM_BLOCK_LOCAL_ONLY",
    `Block ${block.id}@${block.version} operation ${input.operation} runs locally with the block installed; the cloud registry holds its manifest (digest ${block.digest}) but does not execute it`,
  );
}
