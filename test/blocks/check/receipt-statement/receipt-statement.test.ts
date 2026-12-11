import { expect, test } from "bun:test";
import {
  isReceiptStatement,
  toStatement,
  validateStatement,
} from "../../../../src/blocks/check/receipt-statement/index.ts";
import type {
  CheckReceipt,
  ReceiptStatement,
  ReceiptStatementContext,
} from "../../../../src/blocks/check/receipt-statement/index.ts";
import envelope from "../../../../schemas/receipt-statement.json" with { type: "json" };
import goldenFixture from "./fixtures/golden.json" with { type: "json" };

const golden = goldenFixture as unknown as {
  readonly receipt: CheckReceipt;
  readonly context: ReceiptStatementContext;
  readonly statement: ReceiptStatement;
};

function receipt(overrides: Partial<CheckReceipt> = {}): CheckReceipt {
  return {
    version: 1,
    id: "22222222-2222-4222-8222-222222222222",
    status: "PASS",
    subject: "a".repeat(40),
    checkedAt: "2026-12-11T10:00:00.000Z",
    checked: [{ name: "lint", status: "PASS" }],
    reason: "all checks passed",
    inputsDigest: `sha256:${"b".repeat(64)}`,
    digest: `sha256:${"c".repeat(64)}`,
    runs: [],
    ...overrides,
  };
}

function asReceipt(value: unknown): CheckReceipt {
  return value as CheckReceipt;
}

function asContext(value: unknown): ReceiptStatementContext {
  return value as ReceiptStatementContext;
}

function cloneStatement(): ReceiptStatement {
  return JSON.parse(JSON.stringify(toStatement(receipt()))) as ReceiptStatement;
}

function recordOf(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("expected an object");
  }
  return value as Record<string, unknown>;
}

test("golden fixture maps a receipt and context to the exact statement", () => {
  expect(toStatement(golden.receipt, golden.context)).toEqual(golden.statement);
}, 5_000);

test("golden statement survives a JSON round trip and validates", () => {
  const roundTripped: unknown = JSON.parse(JSON.stringify(golden.statement));
  expect(validateStatement(roundTripped)).toEqual({
    ok: true,
    value: golden.statement,
  });
  expect(isReceiptStatement(roundTripped)).toBe(true);
}, 5_000);

test("minimal receipt omits optional predicate fields and defaults classification and verifiedAt", () => {
  const statement = toStatement(receipt());
  expect(Object.keys(statement.predicate).sort()).toEqual(
    [
      "checks",
      "classification",
      "inputsDigest",
      "reason",
      "receiptId",
      "verdict",
      "verifiedAt",
    ].sort(),
  );
  expect(statement.predicate.classification).toBe("internal");
  expect(statement.predicate.verifiedAt).toBe("2026-12-11T10:00:00.000Z");
  expect(statement.subject).toEqual([
    { name: "commit", digest: { gitCommit: "a".repeat(40) } },
  ]);
  expect(validateStatement(statement).ok).toBe(true);
}, 5_000);

test("predicate round trips the receipt verdict checks reason and digests", () => {
  const source = receipt({
    status: "FAIL",
    checked: [{ name: "lint", status: "FAIL" }],
    reason: "lint failed",
  });
  const { predicate } = toStatement(source, {
    verifiedAt: "2026-12-11T10:01:00.000Z",
  });
  expect(predicate.verdict).toBe(source.status);
  expect(predicate.checks).toEqual(source.checked);
  expect(predicate.receiptId).toBe(source.id);
  expect(predicate.reason).toBe(source.reason);
  expect(predicate.inputsDigest).toBe(source.inputsDigest);
  expect(predicate.verifiedAt).toBe("2026-12-11T10:01:00.000Z");
}, 5_000);

test("sha256 subjects map to a bare sha256 digest", () => {
  const prefixed = toStatement(
    receipt({ subject: `sha256:${"d".repeat(64)}` }),
  );
  expect(prefixed.subject).toEqual([
    { name: "subject", digest: { sha256: "d".repeat(64) } },
  ]);
  const bare = toStatement(receipt({ subject: "e".repeat(64) }));
  expect(bare.subject).toEqual([
    { name: "subject", digest: { sha256: "e".repeat(64) } },
  ]);
}, 5_000);

test("uppercase hex subjects normalize to lowercase digests", () => {
  const statement = toStatement(receipt({ subject: "A".repeat(40) }));
  expect(statement.subject).toEqual([
    { name: "commit", digest: { gitCommit: "a".repeat(40) } },
  ]);
}, 5_000);

test("multiple explicit subjects containing the receipt digest are emitted", () => {
  const statement = toStatement(receipt(), {
    subjects: [
      { name: "commit", digest: { gitCommit: "a".repeat(40) } },
      {
        name: "artifact",
        digest: { sha256: "e".repeat(64), gitTree: "f".repeat(40) },
      },
    ],
    treeDigest: "0".repeat(40),
  });
  expect(statement.subject.map((subject) => subject.name)).toEqual([
    "commit",
    "artifact",
    "tree",
  ]);
  expect(statement.subject[1]?.digest).toEqual({
    sha256: "e".repeat(64),
    gitTree: "f".repeat(40),
  });
  expect(validateStatement(statement).ok).toBe(true);
  const carrying = toStatement(receipt(), {
    subjects: [
      {
        name: "artifact",
        digest: { sha256: "e".repeat(64), gitCommit: "a".repeat(40) },
      },
    ],
  });
  expect(carrying.subject).toEqual([
    {
      name: "artifact",
      digest: { sha256: "e".repeat(64), gitCommit: "a".repeat(40) },
    },
  ]);
}, 5_000);

test("supplied subjects without the receipt digest are refused", () => {
  expect(() =>
    toStatement(receipt(), {
      subjects: [{ name: "artifact", digest: { sha256: "e".repeat(64) } }],
    }),
  ).toThrow("subjects must include the receipt subject digest");
  expect(() =>
    toStatement(receipt(), {
      subjects: [{ name: "commit", digest: { gitCommit: "b".repeat(40) } }],
    }),
  ).toThrow("subjects must include the receipt subject digest");
}, 5_000);

test("an unmappable receipt subject without explicit subjects is refused", () => {
  expect(() => toStatement(receipt({ subject: "head" }))).toThrow(
    "cannot be mapped",
  );
}, 5_000);

test("unknown verdict and unknown check status are refused", () => {
  expect(() =>
    toStatement(asReceipt({ ...receipt(), status: "MAYBE" })),
  ).toThrow("unknown receipt verdict");
  expect(() =>
    toStatement(
      receipt({ checked: [{ name: "lint", status: "MAYBE" as never }] }),
    ),
  ).toThrow("unknown check status");
}, 5_000);

test("a PASS verdict without a passed check is refused", () => {
  expect(() => toStatement(receipt({ checked: [] }))).toThrow(
    "at least one passed check",
  );
  expect(() =>
    toStatement(receipt({ checked: [{ name: "lint", status: "FAIL" }] })),
  ).toThrow("at least one passed check");
}, 5_000);

test("invalid optional context fields are refused", () => {
  expect(() => toStatement(receipt(), asContext({ riskTier: 3 }))).toThrow(
    "riskTier",
  );
  expect(() =>
    toStatement(receipt(), asContext({ classification: "secret" })),
  ).toThrow("classification");
  expect(() =>
    toStatement(receipt(), { policyDigest: "not-a-digest" }),
  ).toThrow("policyDigest");
  expect(() => toStatement(receipt(), { producerPins: ["  "] })).toThrow(
    "producerPins",
  );
  expect(() => toStatement(receipt(), { actor: "   " })).toThrow("actor");
  expect(() => toStatement(receipt(), { verifiedAt: "2026-12-11" })).toThrow(
    "verifiedAt",
  );
}, 5_000);

test("an empty producerPins list is omitted rather than emitted", () => {
  const statement = toStatement(receipt(), { producerPins: [] });
  expect("producerPins" in statement.predicate).toBe(false);
}, 5_000);

test("bare policy digests gain the sha256 prefix", () => {
  const statement = toStatement(receipt(), {
    policyDigest: "d".repeat(64),
  });
  expect(statement.predicate.policyDigest).toBe(`sha256:${"d".repeat(64)}`);
}, 5_000);

test("duplicate subjects and uppercase digest algorithms are refused", () => {
  expect(() =>
    toStatement(receipt(), {
      subjects: [
        { name: "commit", digest: { gitCommit: "a".repeat(40) } },
        { name: "commit", digest: { gitCommit: "b".repeat(40) } },
      ],
    }),
  ).toThrow("duplicate subject name");
  expect(() =>
    toStatement(receipt(), {
      subjects: [
        {
          name: "artifact",
          digest: { SHA256: "e".repeat(64) } as never,
        },
      ],
    }),
  ).toThrow("not allowed");
}, 5_000);

test("validator rejects wrong type URIs and unknown predicate keys", () => {
  const wrongType = cloneStatement() as unknown as Record<string, unknown>;
  wrongType._type = "https://example.com/other";
  const wrongTypeResult = validateStatement(wrongType);
  expect(wrongTypeResult.ok).toBe(false);
  if (!wrongTypeResult.ok) {
    expect(wrongTypeResult.errors.join("\n")).toContain("_type");
  }
  const extra = JSON.parse(JSON.stringify(toStatement(receipt()))) as Record<
    string,
    unknown
  >;
  const predicate = recordOf(extra.predicate);
  predicate.unexpected = true;
  const extraResult = validateStatement(extra);
  expect(extraResult.ok).toBe(false);
  if (!extraResult.ok) {
    expect(extraResult.errors.join("\n")).toContain("not allowed");
  }
}, 5_000);

test("validator rejects bad verdicts classifications digests and PASS claims", () => {
  const cases: readonly {
    readonly mutate: (statement: Record<string, unknown>) => void;
    readonly expectText: string;
  }[] = [
    {
      mutate: (statement) => {
        recordOf(statement.predicate).verdict = "MAYBE";
      },
      expectText: "verdict",
    },
    {
      mutate: (statement) => {
        recordOf(statement.predicate).classification = "secret";
      },
      expectText: "classification",
    },
    {
      mutate: (statement) => {
        delete recordOf(statement.predicate).classification;
      },
      expectText: "classification",
    },
    {
      mutate: (statement) => {
        const subject = recordOf((statement.subject as unknown[])[0]);
        recordOf(subject.digest).gitCommit = "A".repeat(40);
      },
      expectText: "lowercase hex",
    },
    {
      mutate: (statement) => {
        const checks = recordOf(statement.predicate).checks as unknown[];
        recordOf(checks[0]).status = "FAIL";
      },
      expectText: "all checks must pass for PASS",
    },
    {
      mutate: (statement) => {
        recordOf(statement.predicate).riskTier = 3;
      },
      expectText: "riskTier",
    },
  ];
  for (const { mutate, expectText } of cases) {
    const statement = JSON.parse(
      JSON.stringify(toStatement(receipt())),
    ) as Record<string, unknown>;
    mutate(statement);
    const result = validateStatement(statement);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.join("\n")).toContain(expectText);
    }
  }
}, 5_000);

test("validator rejects non-objects and empty subjects", () => {
  expect(validateStatement("statement").ok).toBe(false);
  expect(validateStatement(null).ok).toBe(false);
  const statement = JSON.parse(
    JSON.stringify(toStatement(receipt())),
  ) as Record<string, unknown>;
  statement.subject = [];
  const result = validateStatement(statement);
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.errors.join("\n")).toContain("subject");
  }
}, 5_000);

test("impossible calendar dates are refused as timestamps", () => {
  expect(() =>
    toStatement(receipt({ checkedAt: "2026-02-30T10:00:00.000Z" })),
  ).toThrow("checkedAt");
  expect(() =>
    toStatement(receipt({ checkedAt: "2026-02-29T10:00:00.000Z" })),
  ).toThrow("checkedAt");
  expect(() =>
    toStatement(receipt({ checkedAt: "2026-12-11T24:00:00.000Z" })),
  ).toThrow("checkedAt");
  const leap = toStatement(receipt({ checkedAt: "2028-02-29T10:00:00.000Z" }));
  expect(leap.predicate.verifiedAt).toBe("2028-02-29T10:00:00.000Z");
  const statement = JSON.parse(
    JSON.stringify(toStatement(receipt())),
  ) as Record<string, unknown>;
  recordOf(statement.predicate).verifiedAt = "2026-02-30T10:00:00.000Z";
  const result = validateStatement(statement);
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.errors.join("\n")).toContain("verifiedAt");
  }
}, 5_000);

test("a receipt reason within the check receipt contract is preserved at full length", () => {
  const longReason = "x".repeat(501);
  const statement = toStatement(receipt({ reason: longReason }));
  expect(statement.predicate.reason).toBe(longReason);
  const budgetReason = "x".repeat(40_000);
  expect(toStatement(receipt({ reason: budgetReason })).predicate.reason).toBe(
    budgetReason,
  );
  expect(() => toStatement(receipt({ reason: "   " }))).toThrow(
    "receipt reason",
  );
}, 5_000);

test("the final subject count after the tree subject is limited", () => {
  const subjects = Array.from({ length: 256 }, (_entry, index) => ({
    name: `subject-${index}`,
    digest: { gitCommit: "a".repeat(40) },
  }));
  expect(() =>
    toStatement(receipt(), {
      subjects,
      treeDigest: "f".repeat(40),
    }),
  ).toThrow("subject limit");
  expect(() =>
    toStatement(receipt(), {
      subjects: [
        ...subjects,
        { name: "subject-256", digest: { gitCommit: "b".repeat(40) } },
      ],
    }),
  ).toThrow("subject limit");
  expect(toStatement(receipt(), { subjects }).subject).toHaveLength(256);
  expect(
    toStatement(receipt(), {
      subjects: subjects.slice(0, 255),
      treeDigest: "f".repeat(40),
    }).subject,
  ).toHaveLength(256);
}, 5_000);

test("a null verifiedAt from an untyped caller is refused not defaulted", () => {
  expect(() => toStatement(receipt(), asContext({ verifiedAt: null }))).toThrow(
    "verifiedAt",
  );
}, 5_000);

test("validator enforces the subject count and subject name limits", () => {
  const many = JSON.parse(JSON.stringify(toStatement(receipt()))) as Record<
    string,
    unknown
  >;
  const manySubjects = Array.from({ length: 257 }, (_entry, index) => ({
    name: `subject-${index}`,
    digest: { gitCommit: "a".repeat(40) },
  }));
  many.subject = manySubjects;
  const manyResult = validateStatement(many);
  expect(manyResult.ok).toBe(false);
  if (!manyResult.ok) {
    expect(manyResult.errors.join("\n")).toContain("subject limit");
  }
  const longName = JSON.parse(JSON.stringify(toStatement(receipt()))) as Record<
    string,
    unknown
  >;
  const subjects = longName.subject as unknown[];
  recordOf(subjects[0]).name = "x".repeat(501);
  const longResult = validateStatement(longName);
  expect(longResult.ok).toBe(false);
  if (!longResult.ok) {
    expect(longResult.errors.join("\n")).toContain("schema limit");
  }
}, 5_000);

test("envelope schema pins type URIs and lowercase digest algorithms", () => {
  const properties = recordOf(envelope.properties);
  expect(recordOf(properties._type).const).toBe(
    "https://in-toto.io/Statement/v1",
  );
  expect(recordOf(properties.predicateType).const).toBe(
    "https://forge.dev/receipt/v1",
  );
  const defs = recordOf(envelope.$defs);
  const digest = recordOf(defs.ReceiptStatementDigest);
  expect(Object.keys(recordOf(digest.properties)).sort()).toEqual([
    "gitCommit",
    "gitTree",
    "sha256",
  ]);
}, 5_000);

test("a holey checked array is refused instead of emitting a PASS predicate with a null check", () => {
  const holeyChecked: unknown[] = new Array(1);
  expect(() =>
    toStatement(asReceipt({ ...receipt(), checked: holeyChecked })),
  ).toThrow("receipt checked entry must be an object");
  const mixedChecked: unknown[] = new Array(2);
  mixedChecked[0] = { name: "lint", status: "PASS" };
  expect(() =>
    toStatement(asReceipt({ ...receipt(), checked: mixedChecked })),
  ).toThrow("receipt checked entry must be an object");
  expect(() =>
    toStatement(asReceipt({ ...receipt(), checked: [null] })),
  ).toThrow("receipt checked entry must be an object");
  const holeySubjects: unknown[] = new Array(1);
  expect(() =>
    toStatement(receipt(), asContext({ subjects: holeySubjects })),
  ).toThrow("subject entry must be an object");
}, 5_000);

test("isReceiptStatement refuses a wrong type a missing subject and a bad digest", () => {
  const wrongType = cloneStatement() as unknown as Record<string, unknown>;
  wrongType._type = "https://example.com/other";
  expect(isReceiptStatement(wrongType)).toBe(false);
  const missingSubject = cloneStatement() as unknown as Record<string, unknown>;
  delete missingSubject.subject;
  expect(isReceiptStatement(missingSubject)).toBe(false);
  const badDigest = cloneStatement() as unknown as Record<string, unknown>;
  const subject = recordOf((badDigest.subject as unknown[])[0]);
  recordOf(subject.digest).gitCommit = "not-a-digest";
  expect(isReceiptStatement(badDigest)).toBe(false);
}, 5_000);

test("producerPins are capped deduplicated and length limited in toStatement", () => {
  const many = Array.from({ length: 257 }, (_entry, index) => `pin-${index}`);
  expect(() => toStatement(receipt(), { producerPins: many })).toThrow(
    "producerPins exceeds the limit",
  );
  expect(() =>
    toStatement(receipt(), { producerPins: ["x".repeat(501)] }),
  ).toThrow("producerPins entries exceed the length limit");
  const boundary = Array.from(
    { length: 256 },
    (_entry, index) => `pin-${index}`,
  );
  expect(
    toStatement(receipt(), { producerPins: boundary }).predicate.producerPins,
  ).toHaveLength(256);
  expect(
    toStatement(receipt(), { producerPins: ["x".repeat(500)] }).predicate
      .producerPins,
  ).toEqual(["x".repeat(500)]);
  expect(
    toStatement(receipt(), {
      producerPins: ["pin-a", "pin-a", "pin-b"],
    }).predicate.producerPins,
  ).toEqual(["pin-a", "pin-b"]);
}, 5_000);

test("validator caps producerPins count and entry length", () => {
  const many = JSON.parse(JSON.stringify(toStatement(receipt()))) as Record<
    string,
    unknown
  >;
  recordOf(many.predicate).producerPins = Array.from(
    { length: 257 },
    (_entry, index) => `pin-${index}`,
  );
  const manyResult = validateStatement(many);
  expect(manyResult.ok).toBe(false);
  if (!manyResult.ok) {
    expect(manyResult.errors.join("\n")).toContain(
      "producerPins exceeds the limit",
    );
  }
  const longPin = JSON.parse(JSON.stringify(toStatement(receipt()))) as Record<
    string,
    unknown
  >;
  recordOf(longPin.predicate).producerPins = ["x".repeat(501)];
  const longResult = validateStatement(longPin);
  expect(longResult.ok).toBe(false);
  if (!longResult.ok) {
    expect(longResult.errors.join("\n")).toContain(
      "producerPins[0] exceeds the length limit",
    );
  }
  const boundary = JSON.parse(JSON.stringify(toStatement(receipt()))) as Record<
    string,
    unknown
  >;
  recordOf(boundary.predicate).producerPins = Array.from(
    { length: 256 },
    (_entry, index) => `pin-${index}`,
  );
  expect(validateStatement(boundary).ok).toBe(true);
  const boundaryLength = JSON.parse(
    JSON.stringify(toStatement(receipt())),
  ) as Record<string, unknown>;
  recordOf(boundaryLength.predicate).producerPins = ["x".repeat(500)];
  expect(validateStatement(boundaryLength).ok).toBe(true);
}, 5_000);

test("verifiedAt before checkedAt is refused even across offsets", () => {
  expect(() =>
    toStatement(receipt(), { verifiedAt: "2026-12-11T09:59:59.000Z" }),
  ).toThrow("verifiedAt must be at or after checkedAt");
  expect(() =>
    toStatement(receipt(), { verifiedAt: "2026-12-11T11:59:00+02:00" }),
  ).toThrow("verifiedAt must be at or after checkedAt");
  expect(
    toStatement(receipt(), { verifiedAt: "2026-12-11T10:00:00.000Z" }).predicate
      .verifiedAt,
  ).toBe("2026-12-11T10:00:00.000Z");
  expect(
    toStatement(receipt(), { verifiedAt: "2026-12-11T12:00:00+02:00" })
      .predicate.verifiedAt,
  ).toBe("2026-12-11T12:00:00+02:00");
}, 5_000);
