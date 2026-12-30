import { validateBlockId } from "../generated/validators.ts";
import { DEFAULT_PARSE_LIMITS, parseUntrustedJson } from "./untrusted.ts";
export const BODY_BYTES: number = 32 * 1024;
export const EPOCH_CHANGED = "Home epoch changed; reconcile before sending";
export const BATCH_SIZE = 64;
const segment = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

export type StreamReceipt = {
  device: string;
  sequence: number;
  epoch: string;
  txSeq: number;
  revision: number;
};

export type StreamItem = {
  scope: "project" | "user";
  block: string;
  name: string;
  device: string;
  sequence: number;
  author: string;
  body: string;
} & (
  | { kind: "log" }
  | { kind: "record"; key: string; base: number; deleted?: boolean }
);

const label = (s: string) =>
  typeof s === "string" && s.length > 0 && s.length <= 256 && s.isWellFormed();

export class StreamInputError extends Error {}
export class StreamBehind extends Error {}

const logKeys = new Set(
  "scope block name device sequence author body kind".split(" "),
);
const recordKeys = new Set([...logKeys, "key", "base", "deleted"]);

export function parseStreamBody(text: string): unknown {
  if (typeof text !== "string")
    throw new StreamInputError("Invalid stream item");
  const result = parseUntrustedJson(text, {
    ...DEFAULT_PARSE_LIMITS,
    maxBytes: BODY_BYTES,
  });
  if (!result.ok) {
    if (
      result.error.code === "LIMIT_EXCEEDED" &&
      typeof result.error.expected === "object" &&
      result.error.expected !== null &&
      "maxBytes" in result.error.expected
    )
      throw new StreamInputError("Stream body byte limit");
    throw new StreamInputError("Invalid stream JSON");
  }
  return result.value;
}

export function validateStreamItem(item: StreamItem): StreamItem {
  if (!item || typeof item !== "object" || Array.isArray(item))
    throw new StreamInputError("Invalid stream item");
  const allowed = item.kind === "record" ? recordKeys : logKeys;
  for (const key of Object.keys(item))
    if (!allowed.has(key)) throw new StreamInputError("Invalid stream item");
  if (
    !["user", "project"].includes(item.scope) ||
    !validateBlockId(item.block).ok ||
    !label(item.name) ||
    !segment.test(item.name) ||
    !label(item.device) ||
    !label(item.author) ||
    !Number.isSafeInteger(item.sequence) ||
    item.sequence < 1 ||
    (item.kind !== "log" &&
      (item.kind !== "record" ||
        !label(item.key) ||
        !Number.isSafeInteger(item.base) ||
        item.base < 0 ||
        (item.deleted !== undefined && typeof item.deleted !== "boolean")))
  )
    throw new StreamInputError("Invalid stream item");
  if (typeof item.body !== "string")
    throw new StreamInputError("Invalid stream item");
  parseStreamBody(item.body);
  if (item.kind === "record" && item.deleted && item.body !== "null")
    throw new StreamInputError("Deleted stream item cannot carry a body");
  const out = { ...item };
  if (out.kind === "record" && out.deleted === undefined) delete out.deleted;
  return out;
}

export class RevisionConflict extends Error {
  constructor(revision: number, body: string | null) {
    super("Stream revision conflict");
    this.revision = revision;
    this.body = body;
  }
  readonly revision: number;
  readonly body: string | null;
}
