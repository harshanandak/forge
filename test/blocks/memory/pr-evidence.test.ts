import { expect, setDefaultTimeout, test } from "bun:test";
import { ForgeFailure } from "../../../src/contract/failure.ts";
import {
  CLEARING_STATUSES,
  pullReference,
  repositoryPin,
  verifyMergedPr,
  type Refuse,
} from "../../../src/blocks/memory/pr-evidence.ts";

setDefaultTimeout(30_000);

const fail: Refuse = (code, message) => {
  throw new ForgeFailure({ code, message, retry: "never" });
};

const MERGE_SHA = "a".repeat(40);
const PR_URL = "https://github.com/acme/widgets/pull/7";

interface ProviderOverrides {
  readonly origin?: string;
  readonly base?: string | null;
  readonly view?: Record<string, unknown>;
  readonly viewFail?: boolean;
  readonly files?: readonly unknown[];
  readonly filesStdout?: string;
  readonly filesFail?: boolean;
  readonly missing?: readonly string[];
}

function provider(over: ProviderOverrides = {}) {
  const calls: string[][] = [];
  const ok = (stdout: string, exitCode = 0) => ({
    exitCode,
    signal: null,
    stdout,
    stderr: "",
    timedOut: false,
    truncated: false,
    durationMs: 1,
  });
  const failed = () => ok("", 1);
  const view = {
    state: "MERGED",
    baseRefName: "main",
    mergedAt: "2026-12-01T00:00:00Z",
    mergeCommit: { oid: MERGE_SHA },
    url: PR_URL,
    changedFiles: 1,
    ...over.view,
  };
  const entries = over.files ?? [{ filename: "docs/a.md", status: "modified" }];
  const repoView =
    over.base === null
      ? { defaultBranchRef: {} }
      : { defaultBranchRef: { name: over.base ?? "main" } };
  const proc = {
    cwd: "/project",
    resolve(executable: string) {
      return over.missing?.includes(executable)
        ? {
            kind: "unavailable",
            reason: `no ${executable}`,
            remedy: `Install ${executable} and put it on PATH`,
          }
        : { kind: "resolved", path: `tools/${executable}` };
    },
    run(_executable: unknown, argv: readonly string[]) {
      calls.push([...argv]);
      if (argv[0] === "config")
        return Promise.resolve(
          over.origin === undefined ? failed() : ok(over.origin),
        );
      if (argv[0] === "repo")
        return Promise.resolve(ok(JSON.stringify(repoView)));
      if (argv[0] === "pr")
        return Promise.resolve(
          over.viewFail ? failed() : ok(JSON.stringify(view)),
        );
      if (argv[0] === "api")
        return Promise.resolve(
          over.filesFail
            ? failed()
            : ok(
                over.filesStdout ??
                  entries.map((entry) => JSON.stringify(entry)).join("\n"),
              ),
        );
      return Promise.resolve(failed());
    },
  };
  return { proc, environment: { select: () => ({ PATH: "tools" }) }, calls };
}

function verify(over: ProviderOverrides = {}, pr: number | string = 7) {
  const { proc, environment } = provider(over);
  return verifyMergedPr({
    process: proc as never,
    environment,
    ref: pullReference(pr, fail),
    signal: new AbortController().signal,
    deadline: Date.now() + 30_000,
    fail,
  });
}

async function refusalOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ForgeFailure);
    return (error as ForgeFailure).error;
  }
  throw new Error("expected a refusal");
}

test("repositoryPin parses https, ssh, and pull URLs", () => {
  expect(repositoryPin("https://github.com/Acme/Widgets")).toBe(
    "github.com/acme/widgets",
  );
  expect(repositoryPin("https://github.com/acme/widgets.git")).toBe(
    "github.com/acme/widgets",
  );
  expect(repositoryPin("git@github.com:acme/widgets.git")).toBe(
    "github.com/acme/widgets",
  );
  expect(repositoryPin("ssh://git@github.com/acme/widgets")).toBe(
    "github.com/acme/widgets",
  );
  expect(repositoryPin(PR_URL)).toBe("github.com/acme/widgets");
  expect(repositoryPin("not a url")).toBeUndefined();
});

test("pullReference accepts a number, numeric string, or https pull URL", () => {
  expect(pullReference(7, fail)).toEqual({ number: 7 });
  expect(pullReference("7", fail)).toEqual({ number: 7 });
  expect(pullReference(PR_URL, fail)).toEqual({
    number: 7,
    repository: "github.com/acme/widgets",
  });
});

test("pullReference refuses numbers and URLs it cannot read", async () => {
  expect(
    (await refusalOf(Promise.resolve().then(() => pullReference(0, fail))))
      .code,
  ).toBe("INPUT_INVALID");
  expect(
    (
      await refusalOf(
        Promise.resolve().then(() => pullReference("docs/pr", fail)),
      )
    ).code,
  ).toBe("INPUT_INVALID");
  expect(
    (
      await refusalOf(
        Promise.resolve().then(() =>
          pullReference("https://github.com/acme", fail),
        ),
      )
    ).code,
  ).toBe("INPUT_INVALID");
});

test("verified merged PR returns evidence and the complete changed-file list", async () => {
  const { evidence, files } = await verify({
    origin: "git@github.com:acme/widgets.git",
  });
  expect(evidence).toEqual({
    number: 7,
    url: PR_URL,
    repository: "github.com/acme/widgets",
    base: "main",
    mergeCommit: MERGE_SHA,
    mergedAt: "2026-12-01T00:00:00Z",
  });
  expect(files).toEqual([{ filename: "docs/a.md", status: "modified" }]);
});

test("the PR view is scoped to the pinned origin repository", async () => {
  const { proc, environment, calls } = provider({
    origin: "https://github.com/acme/widgets",
  });
  await verifyMergedPr({
    process: proc as never,
    environment,
    ref: pullReference(7, fail),
    signal: new AbortController().signal,
    deadline: Date.now() + 30_000,
    fail,
  });
  const view = calls.find((argv) => argv[0] === "pr");
  expect(view?.slice(0, 5)).toEqual([
    "pr",
    "view",
    "7",
    "--repo",
    "github.com/acme/widgets",
  ]);
  expect(calls.some((argv) => argv.includes("--paginate"))).toBe(true);
});

test("missing gh or git is refused as unavailable", async () => {
  expect((await refusalOf(verify({ origin: "x", missing: ["gh"] }))).code).toBe(
    "UNAVAILABLE",
  );
  expect(
    (await refusalOf(verify({ origin: "x", missing: ["git"] }))).code,
  ).toBe("UNAVAILABLE");
});

test("an origin remote that does not pin is refused", async () => {
  const error = await refusalOf(verify({}));
  expect(error.code).toBe("UNAVAILABLE");
});

test("a PR URL argument naming another repository is refused before provider calls", async () => {
  const error = await refusalOf(
    verify(
      { origin: "https://github.com/acme/widgets" },
      "https://github.com/other/repo/pull/7",
    ),
  );
  expect(error.code).toBe("INPUT_CONFLICT");
});

test("a PR view reporting another repository is refused", async () => {
  const error = await refusalOf(
    verify({
      origin: "https://github.com/acme/widgets",
      view: { url: "https://github.com/other/repo/pull/7" },
    }),
  );
  expect(error.code).toBe("INPUT_CONFLICT");
});

test("a view URL for a different PR number is refused as unreadable", async () => {
  const error = await refusalOf(
    verify({
      origin: "https://github.com/acme/widgets",
      view: { url: "https://github.com/acme/widgets/pull/9" },
    }),
  );
  expect(error.code).toBe("UNAVAILABLE");
});

test("open and closed-unmerged PRs are refused", async () => {
  expect(
    (
      await refusalOf(
        verify({
          origin: "https://github.com/acme/widgets",
          view: { state: "OPEN" },
        }),
      )
    ).code,
  ).toBe("PR_NOT_MERGED");
  expect(
    (
      await refusalOf(
        verify({
          origin: "https://github.com/acme/widgets",
          view: { state: "CLOSED" },
        }),
      )
    ).code,
  ).toBe("PR_NOT_MERGED");
});

test("a PR merged into another base branch is refused", async () => {
  const error = await refusalOf(
    verify({
      origin: "https://github.com/acme/widgets",
      view: { baseRefName: "release" },
    }),
  );
  expect(error.code).toBe("PR_NOT_MERGED");
});

test("the provider default branch is the required base", async () => {
  const error = await refusalOf(
    verify({
      origin: "https://github.com/acme/widgets",
      base: "develop",
      view: { baseRefName: "main" },
    }),
  );
  expect(error.code).toBe("PR_NOT_MERGED");
  const { evidence } = await verify({
    origin: "https://github.com/acme/widgets",
    base: "develop",
    view: { baseRefName: "develop" },
  });
  expect(evidence.base).toBe("develop");
});

test("a repository view without a default branch name is refused", async () => {
  const error = await refusalOf(
    verify({ origin: "https://github.com/acme/widgets", base: null }),
  );
  expect(error.code).toBe("UNAVAILABLE");
});

test("a merge commit that is not a full SHA is refused", async () => {
  for (const oid of ["abc123", "z".repeat(40), { bad: 1 }, null]) {
    const error = await refusalOf(
      verify({
        origin: "https://github.com/acme/widgets",
        view: { mergeCommit: { oid } },
      }),
    );
    expect(error.code).toBe("UNAVAILABLE");
  }
});

test("a non-string merge time is refused", async () => {
  const error = await refusalOf(
    verify({
      origin: "https://github.com/acme/widgets",
      view: { mergedAt: 0 },
    }),
  );
  expect(error.code).toBe("UNAVAILABLE");
});

test("an unparseable merge time is refused", async () => {
  const error = await refusalOf(
    verify({
      origin: "https://github.com/acme/widgets",
      view: { mergedAt: "soon" },
    }),
  );
  expect(error.code).toBe("UNAVAILABLE");
});

test("a truncated changed-file list is refused and clears nothing", async () => {
  const error = await refusalOf(
    verify({
      origin: "https://github.com/acme/widgets",
      view: { changedFiles: 2 },
      files: [
        { filename: "docs/a.md", status: "modified", previous_filename: null },
      ],
    }),
  );
  expect(error.code).toBe("UNAVAILABLE");
});

test("unknown or malformed file entries are refused", async () => {
  for (const files of [
    [{ filename: "docs/a.md", status: "invented", previous_filename: null }],
    [{ status: "modified", previous_filename: null }],
    ["docs/a.md"],
    [{ filename: "docs/a.md", status: "renamed", previous_filename: 3 }],
    [{ filename: "", status: "modified", previous_filename: null }],
  ] as const) {
    const error = await refusalOf(
      verify({ origin: "https://github.com/acme/widgets", files }),
    );
    expect(error.code).toBe("UNAVAILABLE");
  }
  const malformed = await refusalOf(
    verify({
      origin: "https://github.com/acme/widgets",
      filesStdout: "{not json",
    }),
  );
  expect(malformed.code).toBe("UNAVAILABLE");
});

test("a repeated filename is refused as unreadable", async () => {
  const error = await refusalOf(
    verify({
      origin: "https://github.com/acme/widgets",
      view: { changedFiles: 2 },
      files: [
        { filename: "docs/a.md", status: "modified", previous_filename: null },
        { filename: "docs/a.md", status: "added", previous_filename: null },
      ],
    }),
  );
  expect(error.code).toBe("UNAVAILABLE");
});

test("a renamed file still reports its new path for matching", async () => {
  const { files } = await verify({
    origin: "https://github.com/acme/widgets",
    view: { changedFiles: 1 },
    files: [
      {
        filename: "docs/new.md",
        status: "renamed",
        previous_filename: "docs/old.md",
      },
    ],
  });
  expect(files[0]!.filename).toBe("docs/new.md");
});

test("the changed-file call projects fields and reads one entry per line", async () => {
  const { proc, environment, calls } = provider({
    origin: "https://github.com/acme/widgets",
    view: { changedFiles: 3 },
    filesStdout: [
      JSON.stringify({
        filename: "a/one.md",
        status: "added",
        previous_filename: null,
      }),
      JSON.stringify({
        filename: "a/two.md",
        status: "renamed",
        previous_filename: "a/old.md",
      }),
      "",
      JSON.stringify({
        filename: "a/three.md",
        status: "removed",
        previous_filename: null,
      }),
    ].join("\n"),
  });
  const { files } = await verifyMergedPr({
    process: proc as never,
    environment,
    ref: pullReference(7, fail),
    signal: new AbortController().signal,
    deadline: Date.now() + 30_000,
    fail,
  });
  const api = calls.find((argv) => argv[0] === "api");
  expect(api).toEqual([
    "api",
    "--paginate",
    "--hostname",
    "github.com",
    "--jq",
    ".[] | {filename: .filename, status: .status, previous_filename: .previous_filename}",
    "repos/acme/widgets/pulls/7/files?per_page=100",
  ]);
  expect(files).toEqual([
    { filename: "a/one.md", status: "added" },
    { filename: "a/two.md", status: "renamed" },
    { filename: "a/three.md", status: "removed" },
  ]);
});

test("provider call failures are refused as unreadable evidence", async () => {
  expect(
    (
      await refusalOf(
        verify({ origin: "https://github.com/acme/widgets", viewFail: true }),
      )
    ).code,
  ).toBe("UNAVAILABLE");
  expect(
    (
      await refusalOf(
        verify({ origin: "https://github.com/acme/widgets", filesFail: true }),
      )
    ).code,
  ).toBe("UNAVAILABLE");
});

test("a deadline already passed is refused before any provider call", async () => {
  const { proc, environment, calls } = provider({});
  const error = await refusalOf(
    verifyMergedPr({
      process: proc as never,
      environment,
      ref: pullReference(7, fail),
      signal: new AbortController().signal,
      deadline: Date.now() - 1,
      fail,
    }),
  );
  expect(error.code).toBe("INVOCATION_TIMEOUT");
  expect(calls).toEqual([]);
});

test("CLEARING_STATUSES admits edits and renames but never removals", () => {
  for (const status of ["added", "modified", "renamed", "copied", "changed"])
    expect(CLEARING_STATUSES.has(status)).toBe(true);
  expect(CLEARING_STATUSES.has("removed")).toBe(false);
  expect(CLEARING_STATUSES.has("unchanged")).toBe(false);
});

test("verifyMergedPr passes GITHUB_TOKEN and GITHUB_ENTERPRISE_TOKEN and gh config folders and omits unset names", async () => {
  const ghNames = [
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_ENTERPRISE_TOKEN",
    "GITHUB_ENTERPRISE_TOKEN",
    "GH_CONFIG_DIR",
    "XDG_CONFIG_HOME",
  ] as const;
  const cases: ReadonlyArray<{
    readonly source: Record<string, string>;
    readonly expected: Record<string, string>;
  }> = [
    {
      source: { PATH: "tools", GH_CONFIG_DIR: "gh", XDG_CONFIG_HOME: "xdg" },
      expected: { GH_CONFIG_DIR: "gh", XDG_CONFIG_HOME: "xdg" },
    },
    {
      source: { PATH: "tools", GITHUB_TOKEN: "placeholder-github-token" },
      expected: { GITHUB_TOKEN: "placeholder-github-token" },
    },
    {
      source: {
        PATH: "tools",
        GITHUB_ENTERPRISE_TOKEN: "placeholder-enterprise-token",
      },
      expected: { GITHUB_ENTERPRISE_TOKEN: "placeholder-enterprise-token" },
    },
    {
      source: { PATH: "tools" },
      expected: {},
    },
  ];
  for (const row of cases) {
    const seenEnvs: Array<Readonly<Record<string, string>>> = [];
    const base = provider({ origin: "https://github.com/acme/widgets.git" });
    const proc = {
      ...base.proc,
      run(
        executable: { path: string },
        argv: readonly string[],
        options: { env: Readonly<Record<string, string>> },
      ) {
        if (executable.path.endsWith("gh")) seenEnvs.push(options.env);
        return base.proc.run(executable, argv);
      },
    };
    const environment = {
      select: (names: readonly string[]) =>
        Object.fromEntries(
          names
            .filter((name) => name in row.source)
            .map((name) => [name, row.source[name]!]),
        ),
    };
    await verifyMergedPr({
      process: proc as never,
      environment,
      ref: pullReference(7, fail),
      signal: new AbortController().signal,
      deadline: Date.now() + 30_000,
      fail,
    });
    expect(seenEnvs.length).toBeGreaterThan(0);
    for (const env of seenEnvs) {
      for (const name of ghNames) {
        if (name in row.expected) expect(env[name]).toBe(row.expected[name]);
        else expect(name in env).toBe(false);
      }
    }
  }
}, 5000);
