import { expect, setDefaultTimeout, test } from "bun:test";
import { ForgeFailure } from "../../src/contract/failure.ts";
import {
  parseWhyTarget,
  pullRequestUrl,
  runIssueWhy,
  type WhyGitResult,
} from "../../src/assembly/issue-why.ts";

setDefaultTimeout(30_000);

const sha = "a".repeat(40);
const repo = "/repo";
const subject = `Land the trace forge-12 (#34)`;

type GitCall = { readonly args: readonly string[]; readonly cwd?: string };
type Overrides = {
  readonly target?: string;
  readonly file?: string;
  readonly shallow?: boolean;
  readonly filter?: string;
  readonly repository?: boolean;
  readonly tracked?: boolean;
  readonly trackedName?: string;
  readonly blame?: WhyGitResult;
  readonly binary?: boolean;
  readonly body?: string;
  readonly subject?: string;
  readonly boundary?: boolean;
  readonly cloudBound?: boolean;
  readonly show?: (id: string) => unknown;
  readonly evidence?: readonly string[];
  readonly authorTime?: number;
  readonly origin?: string;
  readonly prefix?: string;
  readonly links?: (url: string) => unknown;
};

const reply = (stdout: string, exitCode = 0, stderr = ""): WhyGitResult => ({
  exitCode,
  stdout,
  stderr,
  timedOut: false,
  truncated: false,
});

function blameText(
  commit = sha,
  summary = subject,
  boundary = false,
  authorTime = 1700000000,
): string {
  return [
    `${commit} 1 1 1`,
    "author Ada Lovelace",
    `author-time ${authorTime}`,
    `summary ${summary}`,
    ...(boundary ? ["boundary"] : []),
    "filename src/file.txt",
    "\tline",
    "",
  ].join("\n");
}

async function trace(overrides: Overrides = {}) {
  const file = overrides.file ?? "src/file.txt";
  const calls: GitCall[] = [];
  const nested = { issueShow: 0, issueLinks: 0, decisionList: 0 };
  const answerGit = (args: readonly string[], cwd?: string): WhyGitResult => {
    calls.push({ args: [...args], ...(cwd === undefined ? {} : { cwd }) });
    const command = args[0];
    if (command === "rev-parse" && overrides.repository === false)
      return reply("", 128, "fatal: not a git repository");
    if (command === "rev-parse")
      return reply(
        `${repo}\n${overrides.shallow === true ? "true" : "false"}\n${overrides.prefix ?? ""}\n`,
      );
    if (command === "ls-files") {
      if (overrides.tracked === false)
        return reply("", 1, "error: pathspec did not match");
      return reply(`${overrides.trackedName ?? file}\0`);
    }
    if (command === "check-attr")
      return reply(`${file}\0filter\0${overrides.filter ?? "unspecified"}\0`);
    if (command === "blame")
      return (
        overrides.blame ??
        reply(
          blameText(
            sha,
            overrides.subject ?? subject,
            overrides.boundary,
            overrides.authorTime,
          ),
        )
      );
    if (command === "config")
      return overrides.origin === undefined
        ? reply("", 1)
        : reply(`${overrides.origin}\n`);
    if (command === "grep")
      return overrides.binary === true ? reply("", 1) : reply("");
    if (command === "log") {
      const summary = overrides.subject ?? subject;
      return reply(`\x1f${summary}\n\n${overrides.body ?? "Refs forge-12"}`);
    }
    throw new Error(`unexpected git command ${command}`);
  };
  const result = await runIssueWhy(
    { target: overrides.target ?? `${file}:1` },
    {
      cloudBound: overrides.cloudBound === true,
      realPath: (path) => path.replace("linked-checkout", "repo"),
      runGit: (args, cwd) => Promise.resolve(answerGit(args, cwd)),
      issueShow: async (id) => {
        nested.issueShow += 1;
        if (overrides.show) return await overrides.show(id);
        return {
          id,
          title: `Title for ${id}`,
          status: "open",
        };
      },
      issueLinks: async (url) => {
        nested.issueLinks += 1;
        return (await overrides.links?.(url)) ?? { records: [] };
      },
      decisionList: () => {
        nested.decisionList += 1;
        return Promise.resolve({
          truncated: false,
          decisions: [
            {
              id: "decision-1",
              status: "adopted",
              title: { text: "Trace through the issue" },
              evidence: overrides.evidence ?? ["forge-12"],
            },
          ],
        });
      },
    },
  );
  return { result, calls, nested };
}

function object(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>;
}

test("forge why traces a line to commit, PR, issues, Issue HEAD and adopted decisions", async () => {
  const { result, calls, nested } = await trace();
  const commit = object(result.commit);
  expect(commit).toMatchObject({
    status: "found",
    sha,
    date: "2023-11-14T22:13:20.000Z",
  });
  expect(object(commit.author)).toMatchObject({
    kind: "untrusted",
    text: "Ada Lovelace",
  });
  expect(object(commit.subject)).toMatchObject({
    kind: "untrusted",
    text: subject,
  });
  expect(result.pullRequest).toEqual({ status: "found", number: 34 });
  const issues = object(result.issues);
  expect(issues.status).toBe("found");
  const issue = object((issues.items as unknown[])[0]);
  expect(issue).toMatchObject({
    id: "forge-12",
    status: "found",
    issueStatus: "open",
  });
  expect(object(issue.title)).toMatchObject({
    kind: "untrusted",
    text: "Title for forge-12",
  });
  expect(object(issue.head)).toMatchObject({
    status: "missing",
    reason: "local record stores no Issue HEAD",
  });
  const decisions = object(result.decisions);
  expect(decisions.status).toBe("found");
  expect((decisions.items as unknown[])[0]).toMatchObject({
    id: "decision-1",
    status: "adopted",
  });
  expect(
    new TextEncoder().encode(JSON.stringify(result)).length,
  ).toBeLessThanOrEqual(4096);
  expect(nested).toEqual({
    issueShow: 1,
    issueLinks: 0,
    decisionList: 1,
  });
  const ls = calls.find((call) => call.args[0] === "ls-files");
  expect(ls?.cwd).toBe(repo);
  expect(ls?.args).toContain("-z");
  expect(ls?.args.at(-2)).toBe("--");
  expect(calls.flatMap((call) => call.args)).not.toContain("--no-lazy-fetch");
});

test("an uncommitted line is an explicit missing link", async () => {
  const { result } = await trace({
    blame: reply(blameText("0".repeat(40))),
  });
  expect(result.commit).toEqual({
    status: "missing",
    reason: "line is uncommitted",
  });
  expect(result.pullRequest).toMatchObject({ status: "unavailable" });
});

test("a line past the end is an explicit missing link", async () => {
  const { result } = await trace({
    blame: reply("", 128, "fatal: file src/file.txt has only 2 lines"),
  });
  expect(result.commit).toEqual({
    status: "missing",
    reason: "line past end of file",
  });
});

test("a binary file is an explicit missing link", async () => {
  const { result } = await trace({ binary: true });
  expect(result.commit).toEqual({
    status: "missing",
    reason: "file is binary",
  });
});

test("a file with a git content filter is never blamed", async () => {
  const { result, calls } = await trace({ filter: "lfs" });
  expect(result.commit).toEqual({
    status: "unavailable",
    reason: "file uses a git content filter",
  });
  expect(calls.map((call) => call.args[0])).not.toContain("blame");
});

test("an absolute target outside any repository is reported by file name only", async () => {
  for (const target of [
    "/home/ada/secret/file.txt:3",
    "C:\\Users\\ada\\file.txt:3",
  ]) {
    const { result } = await trace({ repository: false, target });
    expect(result.target).toEqual({ file: "file.txt", line: 3 });
    expect(JSON.stringify(result)).not.toContain("ada");
  }
});

test("a long path stays within the byte cap when the trace stops early", async () => {
  const file = `${"ф".repeat(3_900)}.txt`;
  for (const stopped of [{ tracked: false }, { repository: false }]) {
    const { result } = await trace({ file, ...stopped });
    expect(result.truncated).toBe(true);
    expect(
      new TextEncoder().encode(JSON.stringify(result)).length,
    ).toBeLessThanOrEqual(4096);
  }
});

test("an untracked file is an explicit missing link", async () => {
  const { result } = await trace({ tracked: false });
  expect(result.commit).toEqual({
    status: "missing",
    reason: "file is untracked or absent from HEAD",
  });
});

test("a non-ASCII file name is passed unchanged after the git separator", async () => {
  const file = "src/åファイル.txt";
  const { result, calls } = await trace({ file });
  expect(object(result.target)).toMatchObject({ file });
  for (const command of ["ls-files", "blame", "grep"]) {
    const call = calls.find((entry) => entry.args[0] === command);
    expect(call?.args.at(-2)).toBe("--");
    expect(call?.args.at(-1)).toBe(file);
  }
});

test("a Windows drive path keeps the drive colon inside the file part", () => {
  expect(parseWhyTarget("C:\\repo\\src\\file.txt:12")).toEqual({
    file: "C:\\repo\\src\\file.txt",
    line: 12,
  });
});

test("a shallow boundary commit is not presented as the introducing commit", async () => {
  const { result } = await trace({ shallow: true, boundary: true });
  expect(result.commit).toEqual({
    status: "missing",
    reason: "shallow clone boundary",
  });
});

test("a relative target is resolved from the invocation subfolder then confined to the repository", async () => {
  const { result, calls } = await trace({
    prefix: "sub/",
    target: "file.txt:1",
    file: "sub/file.txt",
  });
  expect(object(result.target)).toMatchObject({ file: "sub/file.txt" });
  const blame = calls.find((entry) => entry.args[0] === "blame");
  expect(blame?.cwd).toBe(repo);
  expect(blame?.args.at(-1)).toBe("sub/file.txt");
});

test.each([`${repo}/sub/file.txt`, "/linked-checkout/sub/file.txt"])(
  "a full path to a repository file is accepted: %s",
  async (target) => {
    const { result } = await trace({
      prefix: "sub/",
      target: `${target}:1`,
      file: "sub/file.txt",
    });
    expect(object(result.target)).toMatchObject({ file: "sub/file.txt" });
  },
);

test.each(["../../outside.txt", "/elsewhere/outside.txt", "/repo-next/x.txt"])(
  "a path outside the repository is refused: %s",
  async (target) => {
    let code = "";
    try {
      await trace({ prefix: "sub/", target: `${target}:1` });
    } catch (error) {
      if (error instanceof ForgeFailure) code = error.error.code;
    }
    expect(code).toBe("INPUT_INVALID");
  },
);

test("a subfolder name containing a newline is kept whole", async () => {
  const { result } = await trace({
    prefix: "sub\npart/",
    target: "file.txt:1",
    file: "sub\npart/file.txt",
  });
  expect(object(result.target)).toMatchObject({ file: "sub\npart/file.txt" });
});

test("a commit without a squash PR reports the missing PR explicitly", async () => {
  const plain = "Land the trace forge-12";
  const { result } = await trace({ subject: plain });
  expect(result.pullRequest).toEqual({
    status: "missing",
    reason: "no PR number in subject",
  });
});

test("a PR without a commit or linked issue reports the missing issue explicitly", async () => {
  const { result } = await trace({
    subject: "Land the trace (#34)",
    body: "no issue id here",
  });
  expect(result.issues).toEqual({
    status: "missing",
    reason: "commit message names no issue",
    items: [],
  });
  expect(result.decisions).toEqual({
    status: "missing",
    reason: "no issue id to match",
    items: [],
  });
});

const refusal = (code: "INPUT_INVALID" | "NOT_FOUND") =>
  new ForgeFailure({ code, message: code, retry: "never" });

test("words shaped like ids are dropped when the project does not use their prefix", async () => {
  const { result } = await trace({
    subject: "Read utf-8 and sha-256 (#34)",
    body: "forge-12 and forge-99",
    show: (id) => {
      if (!id.startsWith("forge-")) throw refusal("INPUT_INVALID");
      if (id === "forge-99") throw refusal("NOT_FOUND");
      return { id, title: "Trace", status: "open" };
    },
  });
  const issues = object(result.issues);
  expect(issues.status).toBe("found");
  expect(issues.items).toMatchObject([
    { id: "forge-12", status: "found" },
    { id: "forge-99", status: "missing" },
  ]);
});

test("issues are not reported as found when every named id is absent", async () => {
  const { result } = await trace({
    show: () => {
      throw refusal("NOT_FOUND");
    },
  });
  expect(object(result.issues).status).toBe("missing");
});

test("an author date JavaScript cannot represent is an unavailable commit", async () => {
  const { result } = await trace({ authorTime: 9_000_000_000_000 });
  expect(result.commit).toEqual({
    status: "unavailable",
    reason: "blame output unreadable",
  });
});

test.each(["3d-tools-12", "123-12"])(
  "a digit-leading prefix names an issue and its decision: %s",
  async (id) => {
    const { result } = await trace({
      subject: `Land ${id}-fix (#34)`,
      body: "Released 2026-01-05",
      evidence: [id],
    });
    expect(object(result.issues).items).toMatchObject([
      { id, status: "found" },
    ]);
    expect(object(result.decisions).status).toBe("found");
  },
);

test.each([
  ["work-12", "forge-12", "found"],
  ["forge-12", "work-12", "found"],
  ["forge-12", "other-12", "missing"],
  ["forge-12", "work-13", "missing"],
])(
  "a commit naming %s and a decision naming %s: %s",
  async (commit, evidence, status) => {
    const { result } = await trace({
      subject: "Trace (#34)",
      body: `${commit} and ${commit.toUpperCase()}`,
      evidence: [evidence],
      show: (id) => {
        if (!/^(?:forge|work)-/.test(id)) throw refusal("INPUT_INVALID");
        return {
          id: id.replace("work-", "forge-"),
          title: "Trace",
          status: "open",
        };
      },
    });
    expect(object(result.issues).items).toMatchObject([{ id: "forge-12" }]);
    expect(object(result.decisions).status).toBe(status);
  },
);

test("two spellings of one issue are listed once", async () => {
  const { result } = await trace({
    body: "work-12 forge-12",
    show: () => ({ id: "forge-12", title: "Trace", status: "open" }),
  });
  expect(object(result.issues).items).toHaveLength(1);
});

test("a long run of hyphenated words is scanned in linear time", async () => {
  const run = `${"a-".repeat(30_000)}x`;
  const started = performance.now();
  await trace({ body: run, evidence: [run] });
  expect(performance.now() - started).toBeLessThan(1000);
});

const linkTo = (...ids: string[]) => ({
  records: ids.map((id) => ({ value: { id, relation: "pr" } })),
});

test("a line whose commit names no issue lists the issues that link its PR", async () => {
  const urls: string[] = [];
  const { result, nested } = await trace({
    subject: "Land the trace (#34)",
    body: "no id here",
    origin: "git@github.com:acme/demo.git",
    links: (url) => {
      urls.push(url);
      return linkTo("forge-12", "forge-12", "forge-14");
    },
  });
  expect(urls).toEqual(["https://github.com/acme/demo/pull/34"]);
  expect(object(result.issues)).toMatchObject({
    status: "found",
    items: [{ id: "forge-12" }, { id: "forge-14" }],
  });
  expect(object(result.decisions).status).toBe("found");
  expect(nested.issueLinks).toBe(1);
});

test("an issue named in the message and linked to the PR is listed once", async () => {
  const { result } = await trace({
    origin: "https://github.com/acme/demo",
    links: () => linkTo("forge-12"),
  });
  expect(object(result.issues).items).toHaveLength(1);
});

test("failed link reads are reported when the message names no issue", async () => {
  const { result } = await trace({
    subject: "Land the trace (#34)",
    body: "no id here",
    origin: "https://github.com/acme/demo",
    links: () => Promise.reject(new Error("store busy")),
  });
  expect(result.issues).toEqual({
    status: "unavailable",
    reason: "commit message names no issue; PR links unavailable",
    items: [],
  });
});

test.each([
  ["https://github.com/acme/demo.git", "https://github.com/acme/demo/pull/7"],
  [
    "https://user:pass@github.com/acme/demo",
    "https://github.com/acme/demo/pull/7",
  ],
  [
    "ssh://git@github.com:22/acme/demo.git",
    "https://github.com/acme/demo/pull/7",
  ],
  ["git@github.com:acme/demo.git", "https://github.com/acme/demo/pull/7"],
  ["C:/work/demo", undefined],
  ["/srv/git/demo.git", undefined],
  ["", undefined],
])("the PR address for origin %s", (origin, expected) => {
  expect(pullRequestUrl(origin, 7)).toBe(expected);
});

test("issue reads stop at twenty and the result says it was truncated", async () => {
  const { result, nested } = await trace({
    body: Array.from({ length: 60 }, (_, at) => `forge-${at + 100}`).join(" "),
  });
  expect(nested.issueShow).toBe(20);
  expect(result.truncated).toBe(true);
});

test("a cloud-bound project avoids local stand-ins for cloud state", async () => {
  const { result, nested } = await trace({ cloudBound: true });
  const issues = object(result.issues);
  const issue = object((issues.items as unknown[])[0]);
  expect(issue).toMatchObject({
    id: "forge-12",
    status: "unavailable",
    reason: "cloud-bound: no network call",
  });
  expect(result.decisions).toEqual({
    status: "unavailable",
    reason: "cloud-bound: no network call",
    items: [],
  });
  expect(nested).toEqual({
    issueShow: 0,
    issueLinks: 0,
    decisionList: 0,
  });
});
