import { readFileSync } from "node:fs";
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
    (args) => {
      expect(args).toEqual(["ls-files", "-z", "--full-name", ":/"]);
      return "src/contract/rooted-paths.ts\0test/tools/review-findings.test.ts\0";
    },
  );
}

test("ranges, Windows paths, pipes, repeated sources and nearby lines", () => {
  const report = run(
    {
      a: `REJECT ${head}
- [later] C:\\Alice\\src\\contract\\rooted-paths.ts:12-18 | a | b | read
- [blocking] C:/Alice/src/contract/rooted-paths.ts:12 | second | ran
- [later] C:/Alice/src/contract/rooted-paths.ts:14 | third | read`,
      b: `APPROVE ${head}
- [later] C:/Alice/src/contract/rooted-paths.ts:12 | fourth | read`,
    },
    undefined,
    ["--answer", "two=b"],
  );
  expect(report.findings).toHaveLength(2);
  expect(report.findings[0]).toMatchObject({
    path: "src/contract/rooted-paths.ts",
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
  expect(r.findings.map((f) => f.line)).toEqual([null, null]);
  expect(r.findings[0]).toMatchObject({
    originalLine: 7,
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
test("checkout paths resolve only to tracked files across sources", () => {
  const log = "C:\\Alice\\ci.log";
  const file = "test/tools/review-findings.test.ts";
  const r = run(
    {
      a:
        "- [later] file:///home/Alice/" +
        file +
        ":4 | see \\\\Alice\\share\\" +
        file +
        ":7 | read\n- [later] /home/Alice/private.ts:3 | unknown | ran",
      [log]:
        "/home/Alice/" +
        file +
        ":\n(fail) see C:\\Alice\\private.ts:2\n/home/Alice/unknown.test.ts:\n(fail) unknown",
    },
    undefined,
    ["--ci-log", log],
  );
  expect(JSON.stringify(r)).not.toContain("Alice");
  expect(r.findings[0]?.sources[0]?.text).toBe("see " + file + ":7");
  expect(r.findings[1]).toMatchObject({
    path: file,
    sources: [{ name: "ci.log", text: "(fail) see [redacted]:2" }],
  });
  expect(r.unparsed).toHaveLength(2);
  expect(() => run({ a: "" }, undefined, ["--ci-log", log])).toThrow(
    /^Cannot read CI log ci\.log$/,
  );
});
test("first finding can cite another commit", () => {
  const r = run(
    { a: "- [later] a.ts:7 | regression in " + "b".repeat(40) + " | read" },
    [page([thread])],
  );
  expect(r.answers[0]?.stale).toBe(false);
  expect(r.findings.map((f) => f.line)).toEqual([7, null]);
});
test("workflow table lists the findings command", () => {
  expect(
    readFileSync(new URL("../../AGENTS.md", import.meta.url), "utf8"),
  ).toMatch(/^\|.*`bun tools\/workflows\/review-findings\.ts`.*\|$/m);
});
