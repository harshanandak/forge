import { hosted } from "./hosted-registration.ts";
import { isObject } from "../../src/core/config/pointer.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { fail, MAX_SHOW_RESPONSE_BYTES } from "./issue-read.ts";
import { MAX_SCAN_ROWS } from "./issue-list.ts";
import type { BlockValue } from "../../src/hosted/families.ts";
import * as store from "./v3-store.ts";

const registryFamily = () => hosted.records("block");
const encoder = new TextEncoder();

function readValidBlock(
  db: SqlDatabase,
  image: store.V3Image,
  key: string,
): BlockValue | undefined {
  const value = store.readV3Value(db, image, "block", key);
  if (value === undefined) return undefined;
  if (!isObject(value) || !registryFamily().slotValid(key, value))
    throw store.unavailable();
  return value;
}

function registry(db: SqlDatabase, image: store.V3Image): BlockValue[] {
  const out: BlockValue[] = [];
  for (const key of image.entries.block.keys()) {
    const value = readValidBlock(db, image, key);
    if (value === undefined) throw store.unavailable();
    out.push(value);
  }
  if (out.length > MAX_SCAN_ROWS)
    throw fail("UNAVAILABLE", "Block registry is over its read budget");
  return out.sort(
    (a, b) =>
      a.id.localeCompare(b.id) ||
      registryFamily().compareVersions(a.version, b.version),
  );
}

function latestVersionById(
  blocks: readonly BlockValue[],
): ReadonlyMap<string, string> {
  const latest = new Map<string, string>();
  for (const block of blocks) {
    const current = latest.get(block.id);
    if (
      current === undefined ||
      registryFamily().compareVersions(block.version, current) > 0
    )
      latest.set(block.id, block.version);
  }
  return latest;
}

function loadBlock(
  db: SqlDatabase,
  image: store.V3Image,
  id: string,
  version?: string,
): BlockValue | undefined {
  if (version !== undefined)
    return readValidBlock(
      db,
      image,
      registryFamily().actions["cloud.block-register"].id(id, version),
    );
  const prefix = `block:${id}@`;
  let latestKey: string | undefined;
  let latestVersion: string | undefined;
  for (const [key, slot] of image.entries.block) {
    if ("deleted" in slot || !key.startsWith(prefix)) continue;
    const candidate = key.slice(prefix.length);
    if (!registryFamily().versionValid(candidate)) throw store.unavailable();
    if (
      latestVersion === undefined ||
      registryFamily().compareVersions(candidate, latestVersion) > 0
    ) {
      latestVersion = candidate;
      latestKey = key;
    }
  }
  return latestKey === undefined
    ? undefined
    : readValidBlock(db, image, latestKey);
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
    if (
      !registryFamily().idValid(id) ||
      !registryFamily().versionValid(version)
    )
      throw fail("INPUT_INVALID", "Invalid block list input");
    after = { id, version };
  }
  const all = registry(db, image);
  const latest = latestVersionById(all);
  const blocks = all.filter(
    (block) =>
      after === undefined ||
      block.id > after.id ||
      (block.id === after.id &&
        registryFamily().compareVersions(block.version, after.version) > 0),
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
      latest: latest.get(block.id) === block.version,
    };
    const size = encoder.encode(JSON.stringify(entry)).length + 1;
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
  if (encoder.encode(JSON.stringify(result)).length > MAX_SHOW_RESPONSE_BYTES)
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
    !registryFamily().idValid(input.id) ||
    (input.version !== undefined &&
      !registryFamily().versionValid(input.version))
  )
    throw fail(
      "INPUT_INVALID",
      "input must be { id, version? } with a valid block id",
    );
  const block = loadBlock(db, image, input.id, input.version);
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
    !registryFamily().idValid(input.id) ||
    (input.version !== undefined &&
      !registryFamily().versionValid(input.version)) ||
    typeof input.operation !== "string" ||
    input.operation.length < 1 ||
    input.operation.length > 128 ||
    (input.args !== undefined && !isObject(input.args))
  )
    throw fail(
      "INPUT_INVALID",
      "input must be { id, version?, operation, args? }",
    );
  const block = loadBlock(db, image, input.id, input.version);
  if (block === undefined) throw fail("NOT_FOUND", "Block was not found");
  if (!block.operations.some((operation) => operation.name === input.operation))
    throw fail("NOT_FOUND", `Block operation ${input.operation} was not found`);
  throw fail(
    "CUSTOM_BLOCK_LOCAL_ONLY",
    `Block ${block.id}@${block.version} operation ${input.operation} runs locally with the block installed; the cloud registry holds its manifest (digest ${block.digest}) but does not execute it`,
  );
}
