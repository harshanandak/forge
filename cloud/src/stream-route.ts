import {
  DEFAULT_PARSE_LIMITS,
  parseUntrustedJson,
} from "../../src/contract/untrusted.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { fail, refusal, type ServeReply } from "../../src/serve/errors.ts";
import { MAX_COMMAND_BODY, MAX_LEASE_BODY } from "../../src/serve/router.ts";
import {
  appendStreams,
  readStreams,
  BATCH_SIZE,
  parseStreamBody,
  RevisionConflict,
  StreamBehind,
  StreamInputError,
  StreamLimitError,
  type StreamItem,
} from "./stream-store.ts";

function fields(value: unknown, keys: string[]) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !keys.includes(key))
  )
    throw fail("INPUT_INVALID", "Unexpected stream request fields");
  return value as Record<string, unknown>;
}

function sequence(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw fail("INPUT_INVALID", "Invalid stream position");
  return value;
}

function position(value: unknown) {
  if (value === undefined) return undefined;
  const { epoch, txSeq, rebuildingFrom } = fields(value, [
    "epoch",
    "txSeq",
    "rebuildingFrom",
  ]);
  if (typeof epoch !== "string")
    throw fail("INPUT_INVALID", "Invalid stream epoch");
  return {
    epoch,
    txSeq: sequence(txSeq),
    ...(rebuildingFrom === undefined
      ? {}
      : { rebuildingFrom: sequence(rebuildingFrom) }),
  };
}

function parse(text: string, maxBytes: number) {
  const result = parseUntrustedJson(text, {
    ...DEFAULT_PARSE_LIMITS,
    maxBytes,
  });
  if (!result.ok)
    throw fail("INPUT_INVALID", "Invalid or over-limit stream JSON");
  return result.value;
}

export function streamReply(
  db: SqlDatabase,
  route: string,
  body: string,
  token: { device: string; approver: string | null },
  owner: boolean,
  beforeWrite?: () => void,
): ServeReply {
  const input = parse(
    body,
    route === "streams/read" ? MAX_LEASE_BODY : MAX_COMMAND_BODY,
  );
  const author = token.approver ?? token.device;
  try {
    if (route === "streams/read") {
      const { since, txSeq } = fields(input, ["since", "txSeq"]);
      const page = readStreams(
        db,
        position(since),
        undefined,
        txSeq === undefined ? 0 : sequence(txSeq),
      );
      if (!page.restart)
        page.changes = page.changes.filter(
          ({ item }) =>
            item.scope === "project" || (owner && item.author === author),
        );
      return { status: 200, body: { ok: true, value: page } };
    }
    const { items, expectedEpoch } = fields(input, ["items", "expectedEpoch"]);
    if (expectedEpoch !== undefined && typeof expectedEpoch !== "string")
      throw fail("INPUT_INVALID", "Invalid expected epoch");
    if (!Array.isArray(items) || !items.length || items.length > BATCH_SIZE)
      throw fail("INPUT_INVALID", "Invalid stream batch size");
    if (
      items.some(
        (item: unknown) =>
          item &&
          typeof item === "object" &&
          "author" in item &&
          item.author !== author,
      )
    )
      return refusal(
        "INPUT_INVALID",
        "Stream author does not match the signed-in account",
      );
    const batch = items.map((raw: unknown) => {
      const item = fields(raw, [
        "author",
        "scope",
        "block",
        "name",
        "sequence",
        "kind",
        "key",
        "base",
        "deleted",
        "body",
      ]);
      if (
        item.kind === "log" &&
        ("key" in item || "base" in item || "deleted" in item)
      )
        throw fail("INPUT_INVALID", "Log items cannot carry record fields");
      if (item.scope === "user" && !owner)
        throw fail(
          "AUTH_FORBIDDEN",
          "User streams require the configured owner's attributed device token",
        );
      if (typeof item.body !== "string" || typeof item.block !== "string")
        throw fail("INPUT_INVALID", "Invalid stream item");
      parseStreamBody(item.body);
      return { ...item, device: token.device, author } as StreamItem;
    });
    const value = appendStreams(
      db,
      { FORGE_HOME_STREAMS: "1" },
      batch,
      undefined,
      beforeWrite,
      expectedEpoch,
    ).map((receipt, index) => ({
      ...receipt,
      device: token.device,
      sequence: batch[index]!.sequence,
    }));
    return { status: 200, body: { ok: true, value } };
  } catch (error) {
    if (error instanceof RevisionConflict)
      return {
        status: 409,
        body: {
          ok: false,
          error: {
            code: "REVISION_CONFLICT",
            message: error.message,
            retry: "never",
            revision: error.revision,
            body: error.body,
          },
        },
      };
    if (error instanceof StreamBehind)
      return refusal("INPUT_CONFLICT", "Home is behind the required txSeq");
    if (error instanceof StreamLimitError)
      return refusal("STORAGE_LIMIT_EXCEEDED", error.message);
    if (error instanceof StreamInputError)
      return refusal("INPUT_INVALID", error.message);
    throw error;
  }
}
