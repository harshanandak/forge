import { expect, setDefaultTimeout, test } from "bun:test";
import { parseProductRegistry } from "../../tools/product/model.ts";

setDefaultTimeout(1000);

const mainWitness = {
  commit: "0123456789abcdef0123456789abcdef01234567",
  sourcePaths: ["src/fixture.ts"],
  testPaths: ["test/fixture.test.ts"],
};

const operation = {
  blockId: "fixture/example",
  declaredOp: "example.show",
  cli: "forge example show",
  mcp: { exposure: "tool", name: "example_show" },
};

const shipped = {
  id: "fixture.shipped",
  title: "Shipped fixture",
  summary: "Released behavior.",
  status: "shipped",
  docs: ["docs/fixture.md"],
  operations: [operation],
  evidence: { ...mainWitness, sinceVersion: "1.0.0", releaseTag: "v1.0.0" },
};

const beta = {
  id: "fixture.beta",
  title: "Beta fixture",
  summary: "Experimental behavior.",
  status: "beta",
  docs: ["docs/fixture.md"],
  operations: [
    {
      namespace: "hub",
      declaredOp: "fixture_hub",
      cli: null,
      mcp: { exposure: "conditional", name: "fixture_hub" },
    },
    {
      ...operation,
      declaredOp: "example.apply",
      cli: "forge example apply",
      mcp: { exposure: "human-only" },
    },
    {
      ...operation,
      declaredOp: "example.describe",
      cli: "forge example describe",
      mcp: { exposure: "not-applicable" },
    },
  ],
  evidence: { ...mainWitness, supportLimitation: "Experimental." },
  relatedFeatures: [shipped.id],
};

const planned = {
  id: "fixture.planned",
  title: "Planned fixture",
  summary: "Proposed behavior.",
  status: "planned",
  docs: [],
  operations: [],
  plannedOperations: [
    {
      ...operation,
      declaredOp: "example.plan",
      cli: "forge example plan",
      mcp: { exposure: "tool", name: "example_plan" },
    },
  ],
  issue: "forge-1",
  evidence: { targetRelease: "R2" },
};

const cut = {
  id: "fixture.cut",
  title: "Cut fixture",
  summary: "Removed behavior.",
  status: "cut",
  docs: [],
  operations: [],
  retiredOperations: ["forge example remove"],
  evidence: { decision: "fixture-decision", reason: "Superseded." },
};

const registry = {
  schemaVersion: "forge.product/1",
  definition: { id: "forge.authority", text: "Fixture definition." },
  positioning: {
    id: "forge.positioning",
    text: "Fixture positioning.",
    references: {
      vendorChoice: [shipped.id],
      selfHosting: [shipped.id],
      mcpHttp: [beta.id, planned.id],
      phoneApproval: [planned.id],
      mergeReceipts: [beta.id],
    },
  },
  features: [shipped, beta, planned, cut],
  release: { version: "1.0.0", support: "Fixture support policy." },
};

test("parses representative rows for all four statuses", () => {
  expect(parseProductRegistry(registry)).toEqual<unknown>(registry);
});

test("parses a planned capability without commands and a cut with issue evidence", () => {
  const { plannedOperations: _plannedOperations, ...capability } = planned;
  const value = {
    ...registry,
    features: [
      shipped,
      beta,
      capability,
      { ...cut, issue: "forge-2", evidence: { reason: "Declined." } },
    ],
  };
  expect(parseProductRegistry(value)).toEqual<unknown>(value);
});

function withFeature(feature: unknown) {
  return { ...registry, features: [feature] };
}

function omitField<T extends object, K extends keyof T>(value: T, key: K) {
  const { [key]: _omitted, ...remaining } = value;
  return remaining;
}

test.each([
  ["missing root object", null, "$"],
  [
    "unsupported schema version",
    { ...registry, schemaVersion: "forge.product/2" },
    "schemaVersion",
  ],
  ["unknown top-level field", { ...registry, extra: true }, "extra"],
  [
    "wrong release version type",
    { ...registry, release: { ...registry.release, version: 1 } },
    "release.version",
  ],
  [
    "wrong definition identifier",
    { ...registry, definition: { ...registry.definition, id: "fixture" } },
    "definition.id",
  ],
  [
    "missing positioning reference",
    {
      ...registry,
      positioning: { ...registry.positioning, references: {} },
    },
    "positioning.references.vendorChoice",
  ],
  [
    "duplicate feature id",
    { ...registry, features: [shipped, { ...beta, id: shipped.id }] },
    "features[1].id",
  ],
  [
    "feature id colliding with a product claim",
    withFeature({ ...shipped, id: "forge.authority" }),
    "features[0].id",
  ],
  [
    "unknown feature field",
    withFeature({ ...shipped, extra: true }),
    "features[0].extra",
  ],
  [
    "unknown status",
    withFeature({ ...shipped, status: "released" }),
    "features[0].status",
  ],
  [
    "wrong status type",
    withFeature({ ...shipped, status: 1 }),
    "features[0].status",
  ],
  [
    "wrong summary type",
    withFeature({ ...shipped, summary: null }),
    "features[0].summary",
  ],
  [
    "wrong docs array item type",
    withFeature({ ...shipped, docs: [false] }),
    "features[0].docs[0]",
  ],
  [
    "missing provenance",
    withFeature(omitField(shipped, "evidence")),
    "features[0].evidence",
  ],
  [
    "shipped without a main witness commit",
    withFeature({
      ...shipped,
      evidence: omitField(shipped.evidence, "commit"),
    }),
    "features[0].evidence.commit",
  ],
  [
    "shipped with an abbreviated commit",
    withFeature({
      ...shipped,
      evidence: { ...shipped.evidence, commit: "0123456" },
    }),
    "features[0].evidence.commit",
  ],
  [
    "shipped without a release tag",
    withFeature({
      ...shipped,
      evidence: omitField(shipped.evidence, "releaseTag"),
    }),
    "features[0].evidence.releaseTag",
  ],
  [
    "shipped without a release version",
    withFeature({
      ...shipped,
      evidence: omitField(shipped.evidence, "sinceVersion"),
    }),
    "features[0].evidence.sinceVersion",
  ],
  [
    "shipped without witness source paths",
    withFeature({
      ...shipped,
      evidence: omitField(shipped.evidence, "sourcePaths"),
    }),
    "features[0].evidence.sourcePaths",
  ],
  [
    "shipped with empty witness source paths",
    withFeature({
      ...shipped,
      evidence: { ...shipped.evidence, sourcePaths: [] },
    }),
    "features[0].evidence.sourcePaths",
  ],
  [
    "empty witness paths",
    withFeature({
      ...shipped,
      evidence: { ...shipped.evidence, testPaths: [] },
    }),
    "features[0].evidence.testPaths",
  ],
  [
    "beta without a support limitation",
    withFeature({ ...beta, evidence: mainWitness }),
    "features[0].evidence.supportLimitation",
  ],
  [
    "unrecognized provenance field",
    withFeature({ ...beta, evidence: { ...beta.evidence, releaseTag: "v1" } }),
    "features[0].evidence.releaseTag",
  ],
  [
    "planned without an issue",
    withFeature(omitField(planned, "issue")),
    "features[0].issue",
  ],
  [
    "planned with an unrecognized target release",
    withFeature({ ...planned, evidence: { targetRelease: "R5" } }),
    "features[0].evidence.targetRelease",
  ],
  [
    "planned with an active operation",
    withFeature({ ...planned, operations: [operation] }),
    "features[0].operations",
  ],
  [
    "released row with a planned operation",
    withFeature({ ...shipped, plannedOperations: [operation] }),
    "features[0].plannedOperations",
  ],
  [
    "cut without a decision or issue",
    withFeature({ ...cut, evidence: { reason: "Declined." } }),
    "features[0].evidence.decision",
  ],
  [
    "cut without a reason",
    withFeature({ ...cut, evidence: { decision: "fixture-decision" } }),
    "features[0].evidence.reason",
  ],
  [
    "operation with an unknown MCP exposure",
    withFeature({
      ...shipped,
      operations: [{ ...operation, mcp: { exposure: "unknown" } }],
    }),
    "features[0].operations[0].mcp.exposure",
  ],
  [
    "operation with a tool name despite its exclusion",
    withFeature({
      ...shipped,
      operations: [
        { ...operation, mcp: { exposure: "human-only", name: "example_show" } },
      ],
    }),
    "features[0].operations[0].mcp.name",
  ],
  [
    "operation with both identity forms",
    withFeature({
      ...shipped,
      operations: [{ ...operation, namespace: "hub" }],
    }),
    "features[0].operations[0].blockId",
  ],
] as const)("rejects %s at the named field", (_name, value, path) => {
  expect(() => parseProductRegistry(value)).toThrow(`${path}:`);
});
