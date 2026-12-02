import { expect, mock, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { recordOccurrence } from "../../../src/blocks/report/store.ts";
import type {
  ReportInput,
  ReportServices,
} from "../../../src/blocks/report/types.ts";

setDefaultTimeout(30_000);

const at = "2026-01-01T00:00:00.000Z";

function file(
  input: ReportInput,
  labels: string[] = [],
  context: Record<string, string> = {},
) {
  const put = mock<ReportServices["state"]["put"]>();
  const { fingerprint } = recordOccurrence(input, {
    crypto: {
      sha256: (text) => createHash("sha256").update(text).digest("hex"),
    },
    state: {
      host: { labels, context, now: () => Date.parse(at) },
      get: () => undefined,
      put,
    },
  });
  expect(put).toHaveBeenCalledTimes(1);
  const [key, value, options] = put.mock.calls[0]!;
  expect(key).toBe(fingerprint);
  expect(options).toEqual({ expectRevision: 0 });
  return { fingerprint, value };
}

function expectedFingerprint(safe: string, kind = "bug") {
  return (
    "fp1:" +
    createHash("sha256")
      .update(JSON.stringify(["fp1", "unknown", "unknown", kind, safe]))
      .digest("hex")
  );
}

test.each([
  ["Deploy --token OpaqueFixtureValue now", "Deploy [redacted] now"],
  ["Run build>/var/lib/PrivateFixture/output.log", "Run build>[redacted]"],
  ["Open |/var/lib/PrivateFixture/output.log", "Open |[redacted]"],
  ["Cannot open Jane  Doe settings", "Cannot open [redacted] settings"],
  ["Cannot open _privateFixture/log.txt", "Cannot open [redacted]"],
  ["Cannot open _cache/a,/Private Two Words/file", "Cannot open [redacted]"],
  ["Deploy --password Alpha,PrivateTail= now", "Deploy [redacted] now"],
  ["Bearer Alpha;PrivateTail= done", "[redacted] done"],
])("stores and hashes the exact redacted text for %j", (message, safe) => {
  const { fingerprint, value } = file({ message }, ["Jane Doe"], {
    forgeVersion: "Invalid Version",
    os: "Bad OS",
    harness: "Private Harness",
    actor: "Private Actor",
    session: "Private Session",
  });
  expect(fingerprint).toBe(expectedFingerprint(safe));
  const stored = value as { summary: string; context: object };
  expect(stored.summary).toBe(safe);
  expect(stored.context).toEqual({
    forgeVersion: "unknown",
    os: "unknown",
    harness: "unknown",
  });
});

test("hashes the whole redacted line with kind and clips by codepoint", () => {
  const prefix = "🪁".repeat(300);
  for (const [suffix, kind] of [
    [" first suffix", "bug"],
    [" another suffix", "bug"],
    [" first suffix", "suggest"],
  ] as const) {
    const message = prefix + suffix;
    const { fingerprint, value } = file({ message, kind });
    expect(fingerprint).toBe(expectedFingerprint(message, kind));
    expect(value).toMatchObject({
      kind,
      summary: prefix,
      count: 1,
    });
  }
});
