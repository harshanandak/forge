import { expect, setDefaultTimeout, test } from "bun:test";
import { selectStateNamespace } from "../../src/assembly/state-namespace.ts";

setDefaultTimeout(30_000);

const report = { builtin: "forge/report" };
const hex = "a1".repeat(32);
const capture = (id = report.builtin, shipped = false) => ({
  manifest: { id },
  shipped,
  digest: `sha256:${hex}`,
});

test("installed report and identical path or package copies get disjoint namespaces", () => {
  expect(selectStateNamespace(capture(report.builtin, true), report)).toBe(
    "~builtin/forge-report-v1",
  );
  for (const source of [{ path: "./copy" }, { package: "@example/report" }])
    expect(selectStateNamespace(capture(), source)).toBe(`~copy/report/${hex}`);
});

test.each([
  [capture(), report],
  [capture(report.builtin, true), { builtin: "forge/work" }],
  [capture("forge/work", true), report],
] as const)(
  "report binding refuses inconsistent source and capture %#",
  (block, source) => {
    expect(() => selectStateNamespace(block, source)).toThrow(
      "PROVIDER_MISSING: Report state binding has inconsistent built-in provenance",
    );
  },
);

test.each([
  "forge/work",
  "forge/check",
  "forge/memory",
  "forge.local/forge-memory",
  `forge.local/${"a".repeat(120)}`,
])("other IDs keep their exact namespace: %s", (id) => {
  expect(selectStateNamespace(capture(id), { path: "./copy" })).toBe(id);
});
