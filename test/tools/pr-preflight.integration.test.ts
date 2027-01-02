import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gitExecutable } from "../../tools/git-executable.ts";
import { changedTestGroups } from "../../tools/test-changed.ts";
import { comparisonBase } from "../../tools/checks/comparison-base.ts";
import {
  pullRequestArgs,
  pullRequestBase,
  pushHead,
  targetRemote,
  upstreamArgs,
  preflightSteps,
  runSteps,
} from "../../tools/workflows/pr-preflight.ts";

test("an undeclared error code fails preflight even with an unrelated filter", () => {
  const cwd = mkdtempSync(join(tmpdir(), "forge-preflight-"));
  try {
    mkdirSync(join(cwd, "src"));
    writeFileSync(
      join(cwd, "src/example.ts"),
      'fail("UNDECLARED_PREFLIGHT_CODE");',
    );
    const lines: string[] = [];
    const status = runSteps(
      preflightSteps(["--filter", "unrelated"], undefined),
      ({ args }) => {
        const file = "test/contract/error-retry.test.ts";
        if (!args.includes(file)) return 0;
        const result = spawnSync(
          process.execPath,
          args.map((arg) => (arg === file ? resolve(file) : arg)),
          { cwd, encoding: "utf8", windowsHide: true },
        );
        expect(result.stderr).toContain(
          "src/example.ts UNDECLARED_PREFLIGHT_CODE",
        );
        return result.status;
      },
      (line) => lines.push(line),
    );
    expect(status).toBe(1);
    expect(lines).toContain("preflight FAIL: error codes; do not push");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30_000);

test("preflight from tools runs the root plan at the repository root", () => {
  const output = execFileSync(
    process.execPath,
    [
      "-e",
      `
    import { preflightSteps, runSteps } from "./workflows/pr-preflight.ts";
    runSteps(preflightSteps(["--affected"], undefined), ({args}, cwd) => {
      console.log(JSON.stringify([cwd ?? process.cwd(), args]));
      return 0;
    }, () => {});
  `,
    ],
    { cwd: resolve("tools"), encoding: "utf8", timeout: 10000 },
  );
  expect(output.trim().split("\n")).toEqual(
    preflightSteps(["--affected"], undefined).map(({ args }) =>
      JSON.stringify([resolve("."), args]),
    ),
  );
}, 30000);

test("affected team-boundary runs once across scans and serial tests", () => {
  const cwd = mkdtempSync(join(tmpdir(), "forge-serial-"));
  try {
    const file = "test/structure/team-boundary.integration.test.ts";
    mkdirSync(join(cwd, "test/structure"), { recursive: true });
    const run = (exe: string, args: string[]) =>
      execFileSync(exe, args, {
        cwd,
        encoding: "utf8",
        timeout: 10000,
        stdio: "pipe",
      });
    const git = gitExecutable();
    run(git, ["init", "-q"]);
    run(git, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.org",
      "commit",
      "--allow-empty",
      "-qm",
      "base",
    ]);
    writeFileSync(
      join(cwd, file),
      'import { test } from "bun:test"; test("team", () => console.log("ran-team"), 1000);',
    );
    const other = "test/tools/cli-speed.integration.test.ts";
    mkdirSync(join(cwd, "test/tools"));
    writeFileSync(
      join(cwd, other),
      'import { test } from "bun:test"; test("other", () => console.log("ran-other"), 1000);',
    );
    run(git, ["add", file, other]);
    const [scans, affected] = preflightSteps(["--affected"], undefined).slice(
      -2,
    );
    const serial = changedTestGroups("HEAD")[1];
    expect(serial).toContain(file);
    expect(run(process.execPath, [...serial])).toContain("ran-team");
    const output =
      run(process.execPath, scans!.args) +
      run(process.execPath, [...serial, ...affected!.args.slice(2)]);
    expect(output).toContain("ran-other");
    expect(output.match(/ran-team/g)).toHaveLength(1);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30000);

const fork = {
  headRepositoryOwner: { login: "alice" },
  headRepository: { name: "forge" },
  baseRefName: "dev",
  isCrossRepository: true,
};
test("only the repository receiving the push supplies the PR base", () => {
  const url = "git@github.com:Alice/forge.git";
  for (const remote of [
    url,
    "https://github.com/alice/forge",
    "ssh://git@github.com:22/alice/forge.git",
    "ssh://git@ssh.github.com:443/alice/forge.git",
  ])
    expect(pullRequestBase([fork], remote)).toBe("dev");
  expect(pullRequestBase([fork], "https://github.com/bob/forge")).toBe("main");
  expect(pullRequestBase([fork], "https://github.com/alice/other")).toBe(
    "main",
  );
  expect(() => pullRequestBase([], "")).toThrow("GITHUB_BASE_REF");
  expect(() => pullRequestBase([fork], "")).toThrow("GITHUB_BASE_REF");
  expect(() =>
    pullRequestBase([{ ...fork, headRepositoryOwner: null }], url),
  ).toThrow("GITHUB_BASE_REF");
  expect(() =>
    pullRequestBase([fork, { ...fork, baseRefName: "main" }], url),
  ).toThrow("GITHUB_BASE_REF");
}, 10000);
test("the pull request lookup names the repository even for a fork or GH_REPO", () => {
  const args = pullRequestArgs("topic", "");
  expect(args[args.indexOf("--repo") + 1]).toBe("harshanandak/forge");
}, 10000);
test("tracking the starting branch leaves the local PR head intact", () => {
  expect(pushHead("topic", "", "dev", "dev")).toBe("topic");
  const cwd = mkdtempSync(join(tmpdir(), "push-target-"));
  try {
    const git = (...args: string[]) =>
      execFileSync(gitExecutable(), args, { cwd, encoding: "utf8" }).trimEnd();
    git("init", "-q", "-b", "topic");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-qm",
      "base",
    );
    git("remote", "add", "origin", "https://github.com/alice/forge.git");
    git("config", "branch.topic.remote", "origin");
    git("config", "branch.topic.merge", "refs/heads/dev");
    expect(git("-c", "push.default=simple", ...upstreamArgs("topic"))).toBe(
      "origin\0\0origin\0refs/remotes/origin/dev",
    );
    expect(git("-c", "push.default=upstream", ...upstreamArgs("topic"))).toBe(
      "origin\0refs/remotes/origin/dev\0origin\0refs/remotes/origin/dev",
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
  for (const [upstream, expected] of [
    ["", "topic"],
    ["main", "main"],
    ["remote", "remote"],
  ] as const) {
    const args = pullRequestArgs("topic", upstream);
    expect(args[args.indexOf("--head") + 1]).toBe(expected);
    expect(args[args.indexOf("--json") + 1]).toContain("headRepositoryOwner");
    expect(Number(args[args.indexOf("--limit") + 1])).toBeGreaterThan(2);
  }
}, 10000);

function initTempRepo(branch: string) {
  const cwd = mkdtempSync(join(tmpdir(), "preflight-base-"));
  const git = (...args: string[]) =>
    execFileSync(gitExecutable(), args, { cwd, encoding: "utf8" }).trimEnd();
  git("init", "-q", "-b", branch);
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "--allow-empty",
    "-qm",
    "base",
  );
  return { cwd, git };
}

test("fork checkouts resolve the comparison base against the real target remote", () => {
  const { cwd, git } = initTempRepo("topic");
  try {
    git("remote", "add", "origin", "https://github.com/alice/forge.git");
    git(
      "remote",
      "add",
      "upstream",
      "https://github.com/harshanandak/forge.git",
    );
    git("update-ref", "refs/remotes/origin/dev", "HEAD");
    git("update-ref", "refs/remotes/upstream/dev", "HEAD");
    const remote = targetRemote(cwd);
    expect(remote).toBe("upstream");
    expect(
      comparisonBase({
        cwd,
        env: { GITHUB_BASE_REMOTE: remote },
        apiBranch: () => "dev",
      }),
    ).toBe("refs/remotes/upstream/dev");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 10000);

test("an explicit push destination named main is kept as the pull request head", () => {
  const { cwd, git } = initTempRepo("topic");
  try {
    git("remote", "add", "origin", "https://github.com/alice/forge.git");
    git("config", "branch.topic.remote", "origin");
    git("config", "branch.topic.merge", "refs/heads/main");
    const [pushTarget, pushRef, upstreamTarget, upstreamRef] = git(
      "-c",
      "push.default=upstream",
      ...upstreamArgs("topic"),
    ).split("\0");
    const pushed = pushRef!.slice(`refs/remotes/${pushTarget}/`.length);
    const tracked = upstreamRef!.slice(
      `refs/remotes/${upstreamTarget}/`.length,
    );
    const head = pushHead("topic", pushed, tracked, "main");
    expect(head).toBe("main");
    const args = pullRequestArgs("topic", head);
    expect(args[args.indexOf("--head") + 1]).toBe("main");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 10000);

test("a renamed local branch tracking origin/topic queries topic as the pull request head", () => {
  const { cwd, git } = initTempRepo("renamed");
  try {
    git("remote", "add", "origin", "https://github.com/alice/forge.git");
    git("update-ref", "refs/remotes/origin/dev", "HEAD");
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/dev");
    git("config", "branch.renamed.remote", "origin");
    git("config", "branch.renamed.merge", "refs/heads/topic");
    const [, pushRef, upstreamTarget, upstreamRef] = git(
      "-c",
      "push.default=simple",
      ...upstreamArgs("renamed"),
    ).split("\0");
    expect(pushRef).toBe("");
    const tracked = upstreamRef!.slice(
      `refs/remotes/${upstreamTarget}/`.length,
    );
    const head = pushHead("renamed", "", tracked, "dev");
    expect(head).toBe("topic");
    const args = pullRequestArgs("renamed", head);
    expect(args[args.indexOf("--head") + 1]).toBe("topic");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 10000);

test("a new branch created from origin/dev with tracking uses the local name before its first push", () => {
  const { cwd, git } = initTempRepo("main");
  try {
    git("remote", "add", "origin", "https://github.com/harshanandak/forge.git");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("update-ref", "refs/remotes/origin/dev", "HEAD");
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    git("checkout", "-q", "--track", "-b", "topic", "origin/dev");
    const [, pushRef, upstreamTarget, upstreamRef] = git(
      "-c",
      "push.default=simple",
      ...upstreamArgs("topic"),
    ).split("\0");
    expect(pushRef).toBe("");
    const prefix = `refs/remotes/${upstreamTarget}/`;
    const tracked = upstreamRef!.slice(prefix.length);
    expect(tracked).toBe("dev");
    const tip = git("symbolic-ref", "-q", prefix + "HEAD");
    const defaultBranch = tip.slice(prefix.length);
    expect(defaultBranch).toBe("main");
    const head = pushHead("topic", "", tracked, defaultBranch);
    expect(head).toBe("topic");
    const args = pullRequestArgs("topic", head);
    expect(args[args.indexOf("--head") + 1]).toBe("topic");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 10000);

test("targetRemote refuses when the real target repository cannot be identified uniquely", () => {
  const { cwd, git } = initTempRepo("topic");
  try {
    git("remote", "add", "origin", "https://github.com/alice/forge.git");
    expect(() => targetRemote(cwd)).toThrow("GITHUB_BASE_REMOTE");
    git("remote", "add", "real", "https://github.com/harshanandak/forge.git");
    git("remote", "add", "upstream", "git@github.com:harshanandak/forge.git");
    expect(() => targetRemote(cwd)).toThrow("GITHUB_BASE_REMOTE");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 10000);
