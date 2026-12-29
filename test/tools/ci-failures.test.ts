import { expect, test, setDefaultTimeout } from "bun:test";
import { groupFailures, render } from "../../tools/workflows/ci-failures.ts";
setDefaultTimeout(1000);
const job = (text: string, name = "linux") => ({
  name,
  text,
  link: "https://example.org/" + name,
});
test("six replayed jobs report two failures once each, with links and main comparison", () => {
  const jobs = ["linux", "windows", "mac", "linux2", "windows2", "mac2"].map(
    (name, i) =>
      job(
        [
          "2026-12-01T12:00:00.000Z (fail) reads [3.00ms]\r\n(fail) writes\r\n(fail) reads",
          "✖ reads (2.01ms)\n✖ writes (3ms)",
          "not ok 1 - reads\nnot ok 2 - writes",
        ][i % 3]!,
        name,
      ),
  );
  const groups = groupFailures([...jobs, ...jobs], new Set(["reads"]));
  expect(groups.map((g) => [g.name, g.status])).toEqual([
    ["reads", "also on main"],
    ["writes", "new"],
  ]);
  for (const group of groups)
    expect(group.jobs).toEqual(jobs.map(({ name, link }) => ({ name, link })));
});
test("later snapshots add failures and distinct attempts still count toward ordering", () => {
  const first = job("(fail) reads");
  const later = job("(fail) reads\n(fail) writes");
  const retry = { ...job("(fail) writes"), link: first.link + "/retry" };
  const original = { name: first.name, link: first.link };
  expect(groupFailures([first, later, first, retry])).toEqual([
    {
      name: "writes",
      status: "",
      jobs: [original, { name: retry.name, link: retry.link }],
    },
    { name: "reads", status: "", jobs: [original] },
  ]);
});
test("job identity uses the full name even when display names truncate alike", () => {
  const prefix = "x".repeat(160);
  const first = job("(fail) reads", prefix + "1");
  const second = { ...first, name: prefix + "2" };
  const groups = groupFailures([first, second, first]);
  expect(groups[0]!.jobs).toHaveLength(2);
});
test("unrecognised snapshots retain each error from the same job", () => {
  expect(
    groupFailures([job("error: disk"), job("fatal: boot")]).map((g) => g.name),
  ).toEqual(["error: disk", "fatal: boot"]);
});
test("static checks normalize separators, sort by job count and retain locations", () => {
  const groups = groupFailures([
    job(
      "src/a.ts(2,3): error TS2304: Missing\nsrc/a.ts\n1 file needs formatting. Run bun fmt to fix it.",
    ),
    job(
      "error: Unexpected any.  @typescript-eslint/no-explicit-any\n    at src\\a.ts:3:7\nsrc\\a.ts\n1 file needs formatting. Run bun fmt to fix it.",
      "win",
    ),
  ]);
  expect(groups.map((g) => g.name)).toEqual([
    "format src/a.ts",
    "src/a.ts(2,3): error TS2304: Missing",
    "src/a.ts:3:7 Unexpected any.  @typescript-eslint/no-explicit-any",
  ]);
});
test("unknown jobs keep first error or fallback, controls removed and output bounded", () => {
  const groups = groupFailures([
    job("boot\n\x1b[31merror: disk\x07" + "x".repeat(300) + "\nfatal: later"),
    job("", "mac"),
  ]);
  expect(render(groups)).toContain("not recognised");
  expect(render(groups)).toContain("error: diskx");
  expect(render(groups)).toContain("mac");
  expect(render(groups)).not.toMatch(/later|\p{Cc}(?!$)(?<!\n)|x{161}/u);
  const many = groupFailures([
    job(Array.from({ length: 52 }, (_, i) => "(fail) case " + i).join("\n")),
  ]);
  expect(render(many)).toContain("2 omitted");
  expect(render(many)).not.toContain("case 50");
});
test("stderr summary before stdout paths and Node failure recap", () => {
  expect(
    groupFailures([
      job(
        "2 files need formatting. Run bun fmt to fix them.\na.ts\nb.ts\n✖ failing tests:\n✖ saves (3ms)\n✖ saves (3ms)",
      ),
    ]).map((g) => g.name),
  ).toEqual(["format a.ts", "format b.ts", "saves"]);
});
test("one title in two files stays two failures, and the closing recap adds none", () => {
  const failure = (file: string) =>
    job(
      [
        "::group::test/" + file + ".test.ts:",
        "(fail) refuses a revoked token [3.00ms]",
        "::endgroup::",
        "1 tests failed:",
        "(fail) refuses a revoked token [3.00ms]",
      ].join("\n"),
      file,
    );
  const onMain = groupFailures([failure("list")]).map((g) => g.name);
  expect(onMain).toEqual(["test/list.test.ts > refuses a revoked token"]);
  expect(
    groupFailures([failure("list"), failure("show")], new Set(onMain)).map(
      (g) => [g.name, g.status],
    ),
  ).toEqual([
    ["test/list.test.ts > refuses a revoked token", "also on main"],
    ["test/show.test.ts > refuses a revoked token", "new"],
  ]);
});
