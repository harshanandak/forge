import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { originRepositoryName } from "../../../src/adapters/vcs-git/index.ts";
import { fakeProcess } from "../process/fake-process.ts";
import { NO_BACKGROUND_WORKTREE_PRUNE } from "../../support/git-history.ts";

setDefaultTimeout(60_000);

const base = mkdtempSync(join(tmpdir(), "forge-origin-config-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", [...NO_BACKGROUND_WORKTREE_PRUNE, ...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.error) throw result.error;
  return result.stdout;
}

let repositories = 0;
function repository(config = ""): string {
  const root = join(base, `r${++repositories}`);
  mkdirSync(root);
  git(root, "init", "-q");
  appendFileSync(join(root, ".git/config"), config);
  return root;
}

const ASKED = "asked-git";
async function nameOf(
  root: string,
  env: Record<string, string> = {},
): Promise<string | undefined> {
  return await originRepositoryName(root, {
    env,
    timeoutMs: 1000,
    maxOutputBytes: 1000,
    process: fakeProcess(["git"], () => ({ stdout: `/repos/${ASKED}\n` })),
  });
}

test.each([
  ["a remote Git wrote itself", (root: string) => root, "alpha"],
  [
    "a folder inside the checkout",
    (root: string) => {
      mkdirSync(join(root, "deep/er"), { recursive: true });
      return join(root, "deep/er");
    },
    "alpha",
  ],
  [
    "a linked worktree",
    (root: string) => {
      git(
        root,
        ...["-c", "user.name=t", "-c", "user.email=t@example.invalid"],
        ...["commit", "-q", "--allow-empty", "-m", "one"],
      );
      git(root, "worktree", "add", "-q", `${root}-linked`);
      return `${root}-linked`;
    },
    "alpha",
  ],
])("%s names the repository without starting git", async (_, place, name) => {
  const root = repository();
  git(root, "remote", "add", "origin", "https://example.invalid/o/alpha.git");
  expect(await nameOf(place(root))).toBe(name);
});

test("a changed origin is seen by the next read", async () => {
  const root = repository();
  git(root, "remote", "add", "origin", "https://example.invalid/o/alpha.git");
  expect(await nameOf(root)).toBe("alpha");
  git(root, "remote", "set-url", "origin", "git@example.invalid:o/beta.git");
  expect(await nameOf(root)).toBe("beta");
});

const remote = (url: string) => `[remote "origin"]\n\turl = ${url}\n`;

test.each([
  ["the last of two urls", remote("/r/one") + remote("/r/two"), "two"],
  [
    "comments and unrelated quoted values",
    `# note\n[user]\n\tname = "A ; B" # c\n${remote("/r/one ; was two")}`,
    "one",
  ],
  ["section and key case", '[REMOTE "origin"]\n\tURL=/r/one\n', "one"],
  [
    "another remote and a differently cased one",
    `${remote("/r/one")}[remote "Origin"]\n\turl = /r/two\n[remote "fork"]\n\turl = /r/three\n`,
    "one",
  ],
  ["Windows line endings", remote("/r/one").replaceAll("\n", "\r\n"), "one"],
])("%s reads as git reads it", async (_, config, name) => {
  const root = repository(config);
  expect(await nameOf(root)).toBe(name);
  const asked = git(root, "config", "--get", "remote.origin.url").trim();
  expect(asked.split("/").at(-1)).toBe(name);
});

test("the accounts include Forge writes is followed in order", async () => {
  const include = '[include]\n\tpath = "forge/accounts.gitconfig"\n';
  for (const [included, name] of [
    ['[credential "https://example.invalid"]\n\thelper = x\n', "one"],
    [remote("/r/two"), "two"],
  ] as const) {
    const root = repository(remote("/r/one") + include);
    mkdirSync(join(root, ".git/forge"));
    writeFileSync(join(root, ".git/forge/accounts.gitconfig"), included);
    expect(await nameOf(root)).toBe(name);
    expect(git(root, "config", "--get", "remote.origin.url").trim()).toBe(
      `/r/${name}`,
    );
  }
});

test.each([
  ["no origin", "[user]\n\tname = t\n"],
  ["another include", `${remote("/r/one")}[include]\n\tpath = other\n`],
  [
    "a conditional include",
    `${remote("/r/one")}[includeIf "gitdir:/"]\n\tpath = other\n`,
  ],
  ["a repository extension", `${remote("/r/one")}[extensions]\n\tx = true\n`],
  ["the older section spelling", `${remote("/r/one")}[remote.origin]\n\tx = 1`],
  ["an escaped section name", `${remote("/r/one")}[remote "ori\\gin"]\n`],
  ["a setting beside its section", '[remote "origin"] url = /r/one\n'],
  ["a continued line", `${remote("/r/one")}[user]\n\tname = a\\\n\tb\n`],
  ["an unfinished quote", `${remote("/r/one")}[user]\n\tname = "a\n`],
  ["a quoted url", remote('"/r/one"')],
  ["an escaped url", remote("C:\\\\r\\\\one")],
  ["an empty later url", remote("/r/one") + remote("")],
])("git is asked when the config has %s", async (_, config) => {
  expect(await nameOf(repository(config))).toBe(ASKED);
});

test("git is asked when the environment can override the config", async () => {
  const root = repository(remote("/r/one"));
  for (const name of ["GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS"])
    expect(await nameOf(root, { [name]: "x" })).toBe(ASKED);
});

test("git is asked when the folder is not a whole repository", async () => {
  const root = repository(remote("/r/one"));
  rmSync(join(root, ".git/HEAD"));
  expect(await nameOf(root)).toBe(ASKED);
});

test.each([
  ["empty", ""],
  ["malformed", "not-a-ref\n"],
])("git is asked when HEAD is %s", async (_, content) => {
  const root = repository(remote("/r/one"));
  writeFileSync(join(root, ".git/HEAD"), content);
  expect(await nameOf(root)).toBe(ASKED);
});

test("git is asked when the config exceeds the plain read limit", async () => {
  const root = repository(remote("/r/one") + `# ${"x".repeat(1_048_600)}\n`);
  expect(await nameOf(root)).toBe(ASKED);
});

test("git is asked about a config format it may refuse", async () => {
  const root = repository(remote("/r/one"));
  const path = join(root, ".git/config");
  writeFileSync(
    path,
    readFileSync(path, "utf8").replace(
      "repositoryformatversion = 0",
      "repositoryformatversion = 9",
    ),
  );
  expect(await nameOf(root)).toBe(ASKED);
});

test.each([
  ["an invalid core.bare value", "[core]\n\tbare = nonsense\n"],
  ["a core.worktree setting", "[core]\n\tworktree = sub\n"],
])("git is asked when the config has %s", async (_, setting) => {
  expect(await nameOf(repository(remote("/r/one") + setting))).toBe(ASKED);
});

test("a directory symlink resolves to the target repository's origin", async () => {
  const alpha = repository(remote("/r/alpha"));
  const beta = repository(remote("/r/beta"));
  const target = join(beta, "sub");
  mkdirSync(target);
  const linked = join(alpha, "linked");
  symlinkSync(
    target,
    linked,
    process.platform === "win32" ? "junction" : "dir",
  );
  expect(await nameOf(linked)).toBe("beta");
  const outside = join(base, "outside-target");
  mkdirSync(outside);
  const linkedOutside = join(alpha, "linked-outside");
  symlinkSync(
    outside,
    linkedOutside,
    process.platform === "win32" ? "junction" : "dir",
  );
  expect(await nameOf(linkedOutside)).toBeUndefined();
});

test("git is asked when discovery crosses a nested bare repository", async () => {
  const outer = repository(remote("/r/alpha"));
  const nested = join(outer, "nested.git");
  mkdirSync(nested);
  git(nested, "init", "--bare", "-q");
  git(nested, "remote", "add", "origin", "/r/beta.git");
  expect(await nameOf(nested)).toBe(ASKED);
  expect(await nameOf(join(nested, "refs"))).toBe(ASKED);
});

test("git is asked when commondir is a directory instead of absent", async () => {
  const root = repository(remote("/r/one"));
  mkdirSync(join(root, ".git/commondir"));
  expect(await nameOf(root)).toBe(ASKED);
});

test("git is asked when include.path has trailing non-ASCII whitespace", async () => {
  const root = repository(
    `${remote("/r/one")}[include]\n\tpath = forge/accounts.gitconfig\u00A0\n`,
  );
  mkdirSync(join(root, ".git/forge"));
  writeFileSync(join(root, ".git/forge/accounts.gitconfig"), remote("/r/two"));
  expect(await nameOf(root)).toBe(ASKED);
});

test("long whitespace runs in comments and malformed settings finish quickly", async () => {
  const commentConfig = `# ${" ".repeat(65_536)}z\n${remote("/r/one")}`;
  const malformedConfig = `${remote("/r/one")}[user]\n\ta=${" ".repeat(65_536)}"x\n`;
  const commentRoot = repository(commentConfig);
  const malformedRoot = repository(malformedConfig);
  const started = performance.now();
  expect(await nameOf(commentRoot)).toBe("one");
  expect(await nameOf(malformedRoot)).toBe(ASKED);
  expect(performance.now() - started).toBeLessThan(2000);
});
