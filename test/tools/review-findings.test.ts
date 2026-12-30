import { expect, test, setDefaultTimeout } from "bun:test";
import { collect } from "../../tools/workflows/review-findings.ts";

setDefaultTimeout(5000);
const head = "a".repeat(40);
const args = ["12", "--head", head, "--answer", "one=a"];
const page = (
  nodes: unknown[] = [],
  totalCount = nodes.length,
  hasNextPage = false,
  headRefOid = head,
) => ({
  data: {
    repository: {
      pullRequest: {
        headRefOid,
        reviewThreads: { nodes, totalCount, pageInfo: { hasNextPage } },
      },
    },
  },
});
function run(
  files: Record<string, string>,
  pages = [page()],
  extra: string[] = [],
) {
  return collect(
    [...args, ...extra],
    (file) => {
      if (!(file in files)) throw Error();
      return files[file]!;
    },
    (cmd) => (cmd.includes("graphql") ? JSON.stringify(pages) : head),
    () => "now",
  );
}

test("ranges, Windows paths, pipes, repeated sources and nearby lines", () => {
  const report = run(
    {
      a: `REJECT ${head}
- [later] C:\\src\\a.ts:12-18 | a | b | read
- [blocking] C:/src/a.ts:12 | second | ran
- [later] C:/src/a.ts:14 | third | read`,
      b: `APPROVE ${head}
- [later] C:/src/a.ts:12 | fourth | read`,
    },
    undefined,
    ["--answer", "two=b"],
  );
  expect(report.findings).toHaveLength(2);
  expect(report.findings[0]).toMatchObject({
    line: 12,
    severity: "blocking",
    confirmed: "ran",
    near: [2],
    sources: [
      { name: "one", text: "a | b" },
      { name: "one", text: "second" },
      { name: "two", text: "fourth" },
    ],
  });
  expect(report.findings[1]?.near).toEqual([1]);
});
test("empty, missing verdict, missing line and stale answers remain distinguishable", () => {
  const item = "- [later] a.ts:2 | case | read";
  const r = run(
    {
      a: "",
      b: item + "\n- [blocking] a.ts | missing line | ran",
      c: "REJECT " + "b".repeat(40) + "\n" + item,
    },
    undefined,
    ["--answer", "two=b", "--answer", "three=c"],
  );
  expect(r.answers.map((a) => a.verdict)).toEqual([null, null, "REJECT"]);
  expect(r.answers[2]?.stale).toBe(true);
  expect(r.findings[0]?.sources).toEqual([{ name: "two", text: "case" }]);
  expect(r.unparsed).toEqual([
    { name: "two", text: "- [blocking] a.ts | missing line | ran" },
  ]);
});
test("only failed tests from logs, with original timing per source", () => {
  const r = run(
    {
      a: "",
      x: "test\\a.test.ts:\n(fail) red [2ms]",
      y: "test/a.test.ts:\n(fail) red [3ms]",
      z: "(pass) green\na.ts(1,2): error TS123: nope",
    },
    undefined,
    ["--ci-log", "x", "--ci-log", "y", "--ci-log", "z"],
  );
  expect(r.findings).toHaveLength(1);
  expect(r.findings[0]).toMatchObject({
    path: "test/a.test.ts",
    line: null,
    sources: [
      { name: "x", text: "(fail) red [2ms]" },
      { name: "y", text: "(fail) red [3ms]" },
    ],
  });
});
const thread = {
  id: "new",
  isResolved: false,
  isOutdated: true,
  path: "a.ts",
  line: null,
  originalLine: 7,
  comments: { nodes: [{ author: { login: "git" }, body: "issue" }] },
};
test("all pages including outdated and file-level threads", () => {
  const first = Array.from({ length: 100 }, (_, i) => ({
    ...thread,
    id: String(i),
    isResolved: true,
  }));
  const r = run({ a: "" }, [
    page(first, 102, true),
    page([thread, { ...thread, id: "file", originalLine: null }], 102),
  ]);
  expect(r.findings.map((f) => f.line)).toEqual([7, null]);
  expect(r.findings[0]).toMatchObject({
    outdated: true,
    confirmed: "unknown",
    sources: [{ name: "github:git", text: "issue" }],
  });
});
test("unreadable files, missing pages, GitHub errors and changed heads produce no list", () => {
  expect(() => run({})).toThrow("Cannot read answer for one");
  for (const pages of [
    [],
    [page([], 1, true)],
    [page([], 0, false, "c".repeat(40))],
    [page([thread, thread])],
  ])
    expect(() => run({ a: "" }, pages)).toThrow();
  expect(() =>
    collect(
      args,
      () => "",
      () => {
        throw Error("offline");
      },
      () => "now",
    ),
  ).toThrow("offline");
  expect(() =>
    collect(
      args,
      () => "",
      (cmd) =>
        cmd.includes("graphql") ? JSON.stringify([page()]) : "d".repeat(40),
      () => "now",
    ),
  ).toThrow("head changed");
});
