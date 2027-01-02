import { expect, setDefaultTimeout, test } from "bun:test";
import {
  clusterPrFailures,
  main,
  normalizeFailureSignature,
} from "../../tools/workflows/ci-failure-clusters.ts";

setDefaultTimeout(5000);

test("runner noise leaves the assertion intact", () => {
  expect(
    normalizeFailureSignature(
      "linux\ttest\t2027-01-01T12:00:00.123Z [runner 1] AssertionError: expected 3 at /tmp/job-a PID=123 in 22ms",
    ),
  ).toBe(
    normalizeFailureSignature(
      "[12:00:01] AssertionError: expected 3 at /var/tmp/job-b pid: 456 in 1.2s",
    ),
  );
});

test("a repeated test counts once per PR and sorts shared failures first", () => {
  expect(
    clusterPrFailures([
      { pr: 12, log: "(fail) saves [12ms]\n(fail) loads" },
      { pr: 12, log: "(fail) loads" },
      { pr: 2, log: "(fail) saves [1.5s]" },
    ]),
  ).toEqual([
    { signature: "saves", prs: [2, 12], status: "shared" },
    { signature: "loads", prs: [12], status: "isolated" },
  ]);
});

test("different assertions stay isolated despite identical exit messages", () => {
  const logs = [1, 2].map((pr) => ({
    pr,
    log: `AssertionError: expected ${pr}\n##[error]Process completed with exit code 1.`,
  }));
  expect(clusterPrFailures(logs).map((row) => row.prs)).toEqual([[1], [2]]);
});

test("empty and passing logs yield no failures", () => {
  expect(clusterPrFailures([])).toEqual([]);
  expect(clusterPrFailures([{ pr: 1, log: "(pass) saves\n0 fail" }])).toEqual(
    [],
  );
});

test("JSON CLI reads stdin and rejects malformed inputs with exit 2", () => {
  const output: string[] = [];
  const run = (input: string) =>
    main(
      ["--json", "--input", "-"],
      () => input,
      (line) => output.push(line),
    );
  expect(run("[]")).toBe(0);
  expect(JSON.parse(output[0]!)).toEqual({ ok: true, clusters: [] });
  for (const value of ["{", '[{"pr":0,"log":"error"}]', "null"]) {
    expect(run(value)).toBe(2);
    expect(JSON.parse(output.at(-1)!)).toMatchObject({ ok: false });
  }
});

test("CLI accepts multiple saved logs", () => {
  const output: string[] = [];
  expect(
    main(
      ["3:a", "4:b", "--json"],
      () => "(fail) saves",
      (line) => output.push(line),
    ),
  ).toBe(0);
  expect(JSON.parse(output[0]!)).toEqual({
    ok: true,
    clusters: [{ signature: "saves", prs: [3, 4], status: "shared" }],
  });
});
