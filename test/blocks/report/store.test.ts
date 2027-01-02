import { expect, mock, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  CORE_ERROR_CODES,
  recordOccurrence,
  recordOccurrenceWith,
} from "../../../src/blocks/report/store.ts";
import { showReport } from "../../../src/blocks/report/show.ts";
import { topReport } from "../../../src/blocks/report/top.ts";
import type {
  ReportInput,
  ReportServices,
} from "../../../src/blocks/report/types.ts";
import type { StateOwner } from "../../../src/core/state/index.ts";
import type { BatchEntry } from "../../../src/ports/state.ts";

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

function expectedFingerprint(
  safe: string,
  kind = "bug",
  op = "unknown",
  code = "unknown",
) {
  return (
    "fp1:" +
    createHash("sha256")
      .update(JSON.stringify(["fp1", op, code, kind, safe]))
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

test("fingerprint_separates_op_and_code", () => {
  const message = "Missing title";
  const byOpAndCode = file({
    message,
    op: "check.run",
    code: "INPUT_INVALID",
  });
  const otherCode = file({
    message,
    op: "check.run",
    code: "OUTPUT_INVALID",
  });
  const otherOp = file({ message, op: "issue.list", code: "INPUT_INVALID" });
  expect(byOpAndCode.fingerprint).toBe(
    expectedFingerprint(message, "bug", "check.run", "INPUT_INVALID"),
  );
  expect(
    new Set([
      byOpAndCode.fingerprint,
      otherCode.fingerprint,
      otherOp.fingerprint,
    ]).size,
  ).toBe(3);
});

test("stored_op_and_code_are_persisted_not_unknown", () => {
  const { value } = file({
    message: "Missing title",
    op: "check.run",
    code: "INTERNAL",
  });
  expect(value).toMatchObject({ op: "check.run", code: "INTERNAL" });
});

test("invalid_op_or_code_falls_back_to_unknown", () => {
  const message = "Missing title";
  for (const [input, op, code] of [
    [{ message, op: "BAD OP", code: "INTERNAL" }, "unknown", "INTERNAL"],
    [{ message, op: "check.run", code: "MADE_UP" }, "check.run", "unknown"],
    [{ message, op: "check", code: "internal" }, "unknown", "unknown"],
    [{ message, op: "", code: "" }, "unknown", "unknown"],
  ] as const) {
    const { fingerprint, value } = file(input);
    expect(value).toMatchObject({ op, code });
    expect(fingerprint).toBe(expectedFingerprint(message, "bug", op, code));
  }
});

test("legacy_unknown_row_still_readable", () => {
  const fingerprint = expectedFingerprint("Legacy summary");
  const legacy = {
    v: 1,
    fingerprintVersion: "fp1",
    fingerprint,
    kind: "bug",
    op: "unknown",
    code: "unknown",
    summary: "Legacy summary",
    context: { forgeVersion: "1.2.3", os: "linux", harness: "cli" },
    count: 2,
    firstSeen: at,
    lastSeen: at,
  };
  const owner = {
    getBounded: () => [{ value: legacy, revision: 1 }],
  } as unknown as StateOwner;
  expect(
    showReport(owner, "forge/report", { fingerprint }, [], () => undefined),
  ).toMatchObject({
    report: {
      fingerprint,
      count: 2,
      kind: "bug",
      summary: "Legacy summary",
    },
  });
});

test("future_last_seen_does_not_suppress", () => {
  const attempt = (
    previous: { count: number; firstSeen: string; lastSeen: string },
    auto = true,
  ) => {
    const put = mock<ReportServices["state"]["put"]>();
    const { count } = recordOccurrence(
      { message: "Future seen", auto },
      {
        crypto: {
          sha256: (text) => createHash("sha256").update(text).digest("hex"),
        },
        state: {
          host: { labels: [], context: {}, now: () => Date.parse(at) },
          get: () => ({ value: previous, revision: 3 }) as never,
          put,
        },
      },
    );
    return {
      count,
      puts: put.mock.calls.length,
      value: put.mock.calls[0]?.[1] as
        { count: number; firstSeen: string; lastSeen: string } | undefined,
    };
  };
  const first = attempt({
    count: 2,
    firstSeen: at,
    lastSeen: "2026-01-01T00:04:00.000Z",
  });
  expect(first).toMatchObject({ count: 3, puts: 1 });
  expect(first.value).toMatchObject({ lastSeen: at });
  expect(
    attempt(first.value ?? { count: 3, firstSeen: at, lastSeen: at }),
  ).toMatchObject({ count: 3, puts: 0 });
  expect(
    attempt({ count: 2, firstSeen: at, lastSeen: "2026-01-01T00:00:30.000Z" }),
  ).toMatchObject({ count: 2, puts: 0 });
  expect(
    attempt(
      { count: 2, firstSeen: at, lastSeen: "2026-01-01T00:04:00.000Z" },
      false,
    ),
  ).toMatchObject({ count: 3, puts: 1 });
});

test("rollback_below_first_seen_keeps_row_writable", () => {
  const attempt = (
    previous: { count: number; firstSeen: string; lastSeen: string },
    auto = true,
  ) => {
    const put = mock<ReportServices["state"]["put"]>();
    const { count } = recordOccurrence(
      { message: "Rollback seen", auto },
      {
        crypto: {
          sha256: (text) => createHash("sha256").update(text).digest("hex"),
        },
        state: {
          host: { labels: [], context: {}, now: () => Date.parse(at) },
          get: () => ({ value: previous, revision: 3 }) as never,
          put,
        },
      },
    );
    return {
      count,
      puts: put.mock.calls.length,
      value: put.mock.calls[0]?.[1] as
        { count: number; firstSeen: string; lastSeen: string } | undefined,
    };
  };
  const future = "2026-01-01T01:00:00.000Z";
  const first = attempt({ count: 2, firstSeen: future, lastSeen: future });
  expect(first).toMatchObject({ count: 3, puts: 1 });
  expect(first.value).toMatchObject({ firstSeen: at, lastSeen: at });
  expect(
    attempt(first.value ?? { count: 3, firstSeen: at, lastSeen: at }, false),
  ).toMatchObject({ count: 4, puts: 1 });
});

test("topReport_caps_at_100_and_defaults_to_20", () => {
  const validRows = Array.from({ length: 105 }, (_, index) => {
    const tag =
      String.fromCharCode(97 + Math.floor(index / 26)) +
      String.fromCharCode(97 + (index % 26));
    const summary = `Synthetic row ${tag}`;
    const fp = expectedFingerprint(summary, "bug", "check.run", "INTERNAL");
    return {
      key: fp,
      value: {
        v: 1,
        fingerprintVersion: "fp1",
        fingerprint: fp,
        kind: "bug",
        op: "check.run",
        code: "INTERNAL",
        summary,
        count: index + 1,
        firstSeen: at,
        lastSeen: at,
      },
    };
  });
  const owner = {
    list: () => validRows,
  } as unknown as StateOwner;
  const defaulted = topReport(owner, "~builtin/forge-report-v1", {}) as {
    reports: { count: number; fingerprint: string }[];
  };
  expect(defaulted.reports).toHaveLength(20);
  expect(defaulted.reports[0]?.count).toBe(105);
  expect(defaulted.reports[19]?.count).toBe(86);
  const capped = topReport(owner, "~builtin/forge-report-v1", {
    limit: 500,
  }) as {
    reports: { count: number; fingerprint: string }[];
  };
  expect(capped.reports).toHaveLength(100);
  expect(capped.reports[0]?.count).toBe(105);
  expect(capped.reports[99]?.count).toBe(6);
});

test("topReport_skips_non_report_keys_and_invalid_dimensions", () => {
  const row = (
    summary: string,
    op: string,
    code: string,
    count: number,
    key?: string,
  ) => {
    const fp = expectedFingerprint(summary, "bug", op, code);
    return {
      fp,
      record: {
        key: key ?? fp,
        value: {
          v: 1,
          fingerprintVersion: "fp1",
          fingerprint: key ?? fp,
          kind: "bug",
          op,
          code,
          summary,
          count,
          firstSeen: at,
          lastSeen: at,
        },
      },
    };
  };
  const valid = row("Valid row", "check.run", "INTERNAL", 1);
  const overlongOp = row("Overlong op row", "a".repeat(44), "INTERNAL", 10);
  const emptyCode = row("Empty code row", "check.run", "", 11);
  const controlOp = row("Control op row", "a\nb", "INTERNAL", 12);
  const ignored = row(
    "Ignored bundle row",
    "check.run",
    "INTERNAL",
    99,
    "bundle/ignored",
  );
  let seenPrefix: string | undefined;
  const owner = {
    list: (_ns: string, prefix?: string) => {
      seenPrefix = prefix;
      return [
        valid.record,
        overlongOp.record,
        emptyCode.record,
        controlOp.record,
        ignored.record,
      ];
    },
  } as unknown as StateOwner;
  expect(topReport(owner, "~builtin/forge-report-v1", { limit: 10 })).toEqual({
    reports: [
      {
        fingerprint: valid.fp,
        count: 1,
        op: "check.run",
        code: "INTERNAL",
        kind: "bug",
        lastSeen: at,
      },
    ],
  });
  expect(seenPrefix).toBe("fp1:");
});

test("mismatched_previous_row_fingerprint_refuses_recordOccurrence_before_write", () => {
  const foreign = expectedFingerprint("Foreign row");
  const put = mock<ReportServices["state"]["put"]>();
  const putMany = mock<NonNullable<ReportServices["state"]["putMany"]>>();
  const saveDebug = mock<
    NonNullable<ReportServices["state"]["host"]["saveDebug"]>
  >(() => "not-attempted");
  const services: ReportServices = {
    crypto: {
      sha256: (text) => createHash("sha256").update(text).digest("hex"),
    },
    state: {
      host: { labels: [], context: {}, now: () => Date.parse(at), saveDebug },
      get: () =>
        ({
          value: {
            fingerprint: foreign,
            count: 2,
            firstSeen: at,
            lastSeen: at,
          },
          revision: 3,
        }) as never,
      put,
      putMany,
    },
  };
  expect(() =>
    recordOccurrence({ message: "Target row", auto: true }, services),
  ).toThrow("Report fingerprint does not match key");
  expect(() =>
    recordOccurrence({ message: "Target row", auto: false }, services),
  ).toThrow("Report fingerprint does not match key");
  expect(put).toHaveBeenCalledTimes(0);
  expect(putMany).toHaveBeenCalledTimes(0);
  expect(saveDebug).toHaveBeenCalledTimes(0);
});

test("mismatched_previous_row_fingerprint_refuses_recordOccurrenceWith_before_write", () => {
  const foreign = expectedFingerprint("Foreign row");
  const put = mock<ReportServices["state"]["put"]>();
  const putMany = mock<NonNullable<ReportServices["state"]["putMany"]>>();
  const saveDebug = mock<
    NonNullable<ReportServices["state"]["host"]["saveDebug"]>
  >(() => "not-attempted");
  const extra: BatchEntry[] = [
    { key: "extra/1", value: { ok: true }, expectRevision: 0 },
  ];
  const services: ReportServices = {
    crypto: {
      sha256: (text) => createHash("sha256").update(text).digest("hex"),
    },
    state: {
      host: { labels: [], context: {}, now: () => Date.parse(at), saveDebug },
      get: () =>
        ({
          value: {
            fingerprint: foreign,
            count: 2,
            firstSeen: at,
            lastSeen: at,
          },
          revision: 3,
        }) as never,
      put,
      putMany,
    },
  };
  expect(() =>
    recordOccurrenceWith(
      { message: "Target row", auto: true },
      services,
      extra,
    ),
  ).toThrow("Report fingerprint does not match key");
  expect(() =>
    recordOccurrenceWith(
      { message: "Target row", auto: false },
      services,
      extra,
    ),
  ).toThrow("Report fingerprint does not match key");
  expect(put).toHaveBeenCalledTimes(0);
  expect(putMany).toHaveBeenCalledTimes(0);
  expect(saveDebug).toHaveBeenCalledTimes(0);
});

test("matching_previous_row_fingerprint_still_increments", () => {
  const fingerprint = expectedFingerprint("Matching row");
  const put = mock<ReportServices["state"]["put"]>();
  const result = recordOccurrence(
    { message: "Matching row" },
    {
      crypto: {
        sha256: (text) => createHash("sha256").update(text).digest("hex"),
      },
      state: {
        host: { labels: [], context: {}, now: () => Date.parse(at) },
        get: () =>
          ({
            value: {
              fingerprint,
              count: 2,
              firstSeen: at,
              lastSeen: at,
            },
            revision: 3,
          }) as never,
        put,
      },
    },
  );
  expect(result).toEqual({
    fingerprint,
    count: 3,
    promotion: "unpromoted",
  });
  expect(put).toHaveBeenCalledTimes(1);
  expect(put.mock.calls[0]?.[0]).toBe(fingerprint);
  expect(put.mock.calls[0]?.[1]).toMatchObject({ fingerprint, count: 3 });
  expect(put.mock.calls[0]?.[2]).toEqual({ expectRevision: 3 });
});

function revisionConflict(message = "REVISION_CONFLICT: stale") {
  return Object.assign(new Error(message), {
    error: { code: "REVISION_CONFLICT", retry: "reconcile_first" },
  });
}

test("forge-1964 recordOccurrence re-reads once when another writer advances the revision", () => {
  const fingerprint = expectedFingerprint("Concurrent row");
  let row = {
    value: { fingerprint, count: 1, firstSeen: at, lastSeen: at },
    revision: 1,
  };
  let gets = 0;
  const put = mock<ReportServices["state"]["put"]>((key, value, options) => {
    if (options.expectRevision !== row.revision) throw revisionConflict();
    row = {
      value: value as typeof row.value,
      revision: row.revision + 1,
    };
    return { key, ...row, updatedAt: at } as never;
  });
  const result = recordOccurrence(
    { message: "Concurrent row" },
    {
      crypto: {
        sha256: (text) => createHash("sha256").update(text).digest("hex"),
      },
      state: {
        host: { labels: [], context: {}, now: () => Date.parse(at) },
        get: () => {
          gets += 1;
          if (gets === 1) return undefined;
          return row as never;
        },
        put,
      },
    },
  );
  expect(result).toEqual({ fingerprint, count: 2, promotion: "unpromoted" });
  expect(gets).toBe(2);
  expect(put).toHaveBeenCalledTimes(2);
  expect(put.mock.calls[0]?.[2]).toEqual({ expectRevision: 0 });
  expect(put.mock.calls[1]?.[2]).toEqual({ expectRevision: 1 });
  expect(row.value.count).toBe(2);
});

test("forge-1964 recordOccurrence does not blindly retry unchanged revision or second conflict", () => {
  const fingerprint = expectedFingerprint("Conflict row");
  const unchangedPut = mock<ReportServices["state"]["put"]>(() => {
    throw revisionConflict();
  });
  let unchangedGets = 0;
  expect(() =>
    recordOccurrence(
      { message: "Conflict row" },
      {
        crypto: {
          sha256: (text) => createHash("sha256").update(text).digest("hex"),
        },
        state: {
          host: { labels: [], context: {}, now: () => Date.parse(at) },
          get: () => {
            unchangedGets += 1;
            return {
              value: { fingerprint, count: 1, firstSeen: at, lastSeen: at },
              revision: 1,
            } as never;
          },
          put: unchangedPut,
        },
      },
    ),
  ).toThrow("REVISION_CONFLICT");
  expect(unchangedPut).toHaveBeenCalledTimes(1);
  expect(unchangedGets).toBe(2);

  let advancingRevision = 1;
  const loopingPut = mock<ReportServices["state"]["put"]>(() => {
    advancingRevision += 1;
    throw revisionConflict();
  });
  expect(() =>
    recordOccurrence(
      { message: "Conflict row" },
      {
        crypto: {
          sha256: (text) => createHash("sha256").update(text).digest("hex"),
        },
        state: {
          host: { labels: [], context: {}, now: () => Date.parse(at) },
          get: () =>
            ({
              value: {
                fingerprint,
                count: advancingRevision,
                firstSeen: at,
                lastSeen: at,
              },
              revision: advancingRevision,
            }) as never,
          put: loopingPut,
        },
      },
    ),
  ).toThrow("REVISION_CONFLICT");
  expect(loopingPut).toHaveBeenCalledTimes(2);
});

test("forge-1964 recordOccurrenceWith re-reads once on occurrence conflict and skips retry when capped", () => {
  const fingerprint = expectedFingerprint("Batch concurrent row");
  let row = {
    value: { fingerprint, count: 1, firstSeen: at, lastSeen: at },
    revision: 1,
  };
  let gets = 0;
  const extra: BatchEntry[] = [
    { key: "marker/1", value: { v: 1 }, expectRevision: 0 },
  ];
  const putMany = mock<NonNullable<ReportServices["state"]["putMany"]>>(
    (entries) => {
      const first = entries[0]!;
      if (first.key === fingerprint && first.expectRevision !== row.revision)
        throw revisionConflict();
      if (first.key === fingerprint)
        row = {
          value: first.value as typeof row.value,
          revision: row.revision + 1,
        };
      return [];
    },
  );
  const result = recordOccurrenceWith(
    { message: "Batch concurrent row" },
    {
      crypto: {
        sha256: (text) => createHash("sha256").update(text).digest("hex"),
      },
      state: {
        host: { labels: [], context: {}, now: () => Date.parse(at) },
        get: () => {
          gets += 1;
          if (gets === 1) return undefined;
          return row as never;
        },
        put: mock<ReportServices["state"]["put"]>(),
        putMany,
      },
    },
    extra,
  );
  expect(result).toEqual({ fingerprint, count: 2, promotion: "unpromoted" });
  expect(putMany).toHaveBeenCalledTimes(2);
  expect(row.value.count).toBe(2);

  const autoPut = mock<ReportServices["state"]["put"]>(() => {
    throw revisionConflict();
  });
  let autoGets = 0;
  const autoResult = recordOccurrence(
    { message: "Batch concurrent row", auto: true },
    {
      crypto: {
        sha256: (text) => createHash("sha256").update(text).digest("hex"),
      },
      state: {
        host: { labels: [], context: {}, now: () => Date.parse(at) },
        get: () => {
          autoGets += 1;
          if (autoGets === 1) return undefined;
          return row as never;
        },
        put: autoPut,
      },
    },
  );
  expect(autoResult).toEqual({
    fingerprint,
    count: 2,
    promotion: "unpromoted",
  });
  expect(autoPut).toHaveBeenCalledTimes(1);

  const cappedPutMany = mock<NonNullable<ReportServices["state"]["putMany"]>>(
    () => {
      throw revisionConflict();
    },
  );
  let cappedGets = 0;
  expect(() =>
    recordOccurrenceWith(
      { message: "Batch concurrent row", auto: true },
      {
        crypto: {
          sha256: (text) => createHash("sha256").update(text).digest("hex"),
        },
        state: {
          host: { labels: [], context: {}, now: () => Date.parse(at) },
          get: () => {
            cappedGets += 1;
            return row as never;
          },
          put: mock<ReportServices["state"]["put"]>(),
          putMany: cappedPutMany,
        },
      },
      extra,
    ),
  ).toThrow("REVISION_CONFLICT");
  expect(cappedGets).toBe(1);
  expect(cappedPutMany).toHaveBeenCalledTimes(1);
});

test("forge-1964 recordOccurrence does not retry non-conflict errors", () => {
  const put = mock<ReportServices["state"]["put"]>(() => {
    throw new Error("DISK_FULL");
  });
  let gets = 0;
  expect(() =>
    recordOccurrence(
      { message: "Non conflict row" },
      {
        crypto: {
          sha256: (text) => createHash("sha256").update(text).digest("hex"),
        },
        state: {
          host: { labels: [], context: {}, now: () => Date.parse(at) },
          get: () => {
            gets += 1;
            return undefined;
          },
          put,
        },
      },
    ),
  ).toThrow("DISK_FULL");
  expect(gets).toBe(1);
  expect(put).toHaveBeenCalledTimes(1);
});

test("forge-1964 recordOccurrence does not retry after saveDebug when the write may have landed", () => {
  const fingerprint = expectedFingerprint("Debug conflict row");
  for (const scenario of ["lost-ack", "competing-rollback"] as const) {
    let row = {
      value: { fingerprint, count: 1, firstSeen: at, lastSeen: at },
      revision: 1,
    };
    const saveDebug = mock<
      NonNullable<ReportServices["state"]["host"]["saveDebug"]>
    >((occurrence) => {
      if (scenario === "lost-ack") {
        row = {
          value: occurrence.value,
          revision: row.revision + 1,
        };
      } else {
        row = {
          value: { fingerprint, count: 2, firstSeen: at, lastSeen: at },
          revision: 2,
        };
      }
      return "unknown";
    });
    const put = mock<ReportServices["state"]["put"]>((_key, value, options) => {
      if (options.expectRevision !== row.revision) throw revisionConflict();
      row = {
        value: value as typeof row.value,
        revision: row.revision + 1,
      };
      return { key: fingerprint, ...row, updatedAt: at } as never;
    });
    let gets = 0;
    expect(() =>
      recordOccurrence(
        { message: "Debug conflict row" },
        {
          crypto: {
            sha256: (text) => createHash("sha256").update(text).digest("hex"),
          },
          state: {
            host: {
              labels: [],
              context: {},
              now: () => Date.parse(at),
              saveDebug,
            },
            get: () => {
              gets += 1;
              return row as never;
            },
            put,
          },
        },
      ),
    ).toThrow("REVISION_CONFLICT");
    expect(gets).toBe(1);
    expect(saveDebug).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledTimes(1);
    expect(row.revision).toBe(2);
    expect(row.value.count).toBe(2);
  }
});

test("forge-1963 keeps Support UTF-8 and Support UTF-16 as separate report rows", () => {
  const rows = new Map<string, { value: unknown; revision: number }>();
  const services: ReportServices = {
    crypto: {
      sha256: (text) => createHash("sha256").update(text).digest("hex"),
    },
    state: {
      host: { labels: [], context: {}, now: () => Date.parse(at) },
      get: (key) => rows.get(key) as never,
      put: (key, value, options) => {
        const current = rows.get(key)?.revision ?? 0;
        if (options.expectRevision !== current) throw revisionConflict();
        rows.set(key, { value, revision: current + 1 });
        return { key, value, revision: current + 1, updatedAt: at } as never;
      },
    },
  };
  const first = recordOccurrence({ message: "Support UTF-8" }, services);
  const second = recordOccurrence({ message: "Support UTF-16" }, services);
  expect(second.fingerprint).not.toBe(first.fingerprint);
  expect(first.count).toBe(1);
  expect(second.count).toBe(1);
  expect(rows.size).toBe(2);
  expect(rows.get(first.fingerprint)?.value).toMatchObject({
    summary: "Support UTF-8",
    count: 1,
  });
  expect(rows.get(second.fingerprint)?.value).toMatchObject({
    summary: "Support UTF-16",
    count: 1,
  });
});

test("RESULT_UNKNOWN is registered in CORE_ERROR_CODES and preserved by recordOccurrence", () => {
  expect(CORE_ERROR_CODES.has("RESULT_UNKNOWN")).toBe(true);
  const { value } = file({
    message: "Copy result unknown",
    op: "mesh.copy",
    code: "RESULT_UNKNOWN",
  });
  expect(value).toMatchObject({ op: "mesh.copy", code: "RESULT_UNKNOWN" });
});
