import { expect, setDefaultTimeout, test } from "bun:test";
import {
  formatContextUri,
  parseContextUri,
} from "../../../../src/blocks/work/context-docs/uri.ts";
import {
  CONTEXT_DOC_KINDS,
  type ContextDocKind,
} from "../../../../src/blocks/work/context-docs/types.ts";

setDefaultTimeout(30_000);

test("context URIs round-trip for every kind", () => {
  for (const kind of CONTEXT_DOC_KINDS) {
    const uri = formatContextUri(kind, "queue-retry.1");
    expect(uri).toBe(`forge-context://${kind}/queue-retry.1`);
    expect(parseContextUri(uri)).toEqual({ kind, id: "queue-retry.1" });
  }
});

test("context URI parsing rejects foreign shapes", () => {
  for (const uri of [
    "skill://doc/queue-retry",
    "forge-context://doc",
    "forge-context://doc/",
    "forge-context:///queue-retry",
    "forge-context://poster/queue-retry",
    "forge-context://doc/queue/retry",
    "forge-context://doc/queue-retry?x=1",
    "forge-context://doc/queue-retry#part",
    "forge-context://doc/-leading-dash",
    "forge-context://doc/has space",
    "",
  ]) {
    expect(parseContextUri(uri), uri).toBeUndefined();
  }
});

test("context URI formatting refuses an invalid kind or id", () => {
  expect(() =>
    formatContextUri("poster" as unknown as ContextDocKind, "queue-retry"),
  ).toThrow("invalid context doc kind");
  expect(() => formatContextUri("doc", "has space")).toThrow(
    "invalid context doc id",
  );
  expect(() => formatContextUri("doc", "a/b")).toThrow(
    "invalid context doc id",
  );
});
