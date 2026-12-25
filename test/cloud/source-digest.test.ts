import { expect, test } from "bun:test";
import { digestValue } from "../../src/core/config/pointer.ts";

const issue = {
  id: "work-1",
  title: "Full",
  body: "Details",
  kind: "task",
  status: "closed",
  labels: ["one"],
  dependsOn: ["work-2"],
  parent: "work-3",
  createdAt: "2026-01-01T00:00:00Z",
  expectedFiles: ["a"],
  actualFiles: ["b"],
  filesAt: "a".repeat(40),
  closeReason: "done",
  withoutReceipt: "legacy",
};

test("each synced field and project prefix affect SHA-256, unlike revision and key order", async () => {
  const { issueDigest } = await import("../../src/source-digest.ts");
  const digest = issueDigest(issue, "forge");
  expect(digest).toBe(digestValue({ ...issue, prefix: "forge" }));
  for (const [key, value] of Object.entries(issue)) {
    const changed =
      key === "status"
        ? "open"
        : key === "kind"
          ? "bug"
          : Array.isArray(value)
            ? ["other"]
            : value + "x";
    expect(issueDigest({ ...issue, [key]: changed }, "forge")).not.toBe(digest);
  }
  expect(issueDigest(issue, "other")).not.toBe(digest);
  expect(
    issueDigest(
      {
        ...Object.fromEntries(Object.entries(issue).reverse()),
        revision: 4,
        prefix: "old",
      },
      "forge",
    ),
  ).toBe(digest);
});

test("closed evidence precedence and optional close reason", async () => {
  const { syncedIssue } = await import("../../src/source-digest.ts");
  const { closeReason, withoutReceipt, ...base } = issue;
  for (const [evidence, expected] of [
    [{ receipt: "R", withoutReceipt }, withoutReceipt],
    [{ receipt: "R" }, "Imported: closed with receipt R"],
    [{}, "Imported: closed before Forge required close evidence"],
  ] as const)
    for (const reason of [{}, { closeReason }, { closeReason: "" }])
      expect(syncedIssue({ ...base, ...evidence, ...reason }, "forge")).toEqual(
        {
          ...base,
          prefix: "forge",
          withoutReceipt: expected,
          ...(reason.closeReason ? reason : {}),
        },
      );
});

test("uploaded stub differs from full issue", async () => {
  const { issueDigest } = await import("../../src/source-digest.ts");
  expect(
    issueDigest({ ...issue, title: "[redacted]", body: "" }, "forge"),
  ).not.toBe(issueDigest(issue, "forge"));
});

test("unknown and mistyped fields fail without issue text", async () => {
  const { issueDigest } = await import("../../src/source-digest.ts");
  for (const bad of [
    { private: "sensitive" },
    { body: 42 },
    { labels: ["sensitive", 1] },
    { receipt: false },
    { revision: "sensitive" },
    { status: "sensitive" },
  ])
    expect(() => issueDigest({ ...issue, ...bad }, "forge")).toThrow(
      /^Invalid synced issue$/,
    );
});
