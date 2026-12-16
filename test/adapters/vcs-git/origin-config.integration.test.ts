import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { originRepositoryName } from "../../../src/adapters/vcs-git/index.ts";
import { fakeProcess } from "../process/fake-process.ts";

setDefaultTimeout(60_000);

const work = mkdtempSync(join(tmpdir(), "forge-origin-config-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));
const env: Record<string, string> = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: join(work, "global.gitconfig"),
};
for (const name of ["PATH", "Path", "SystemRoot", "TEMP", "TMP"])
  if (process.env[name] !== undefined) env[name] = process.env[name]!;
writeFileSync(
  env.GIT_CONFIG_GLOBAL!,
  '[remote "origin"]\n\turl = https://example.invalid/o/Global.git\n',
);

function git(
  cwd: string,
  args: readonly string[],
  extra: Record<string, string> = {},
) {
  return spawnSync("git", args, {
    cwd,
    env: { ...env, ...extra },
    encoding: "utf8",
    windowsHide: true,
  });
}

function must(cwd: string, ...args: string[]): void {
  const result = git(cwd, args);
  if (result.status !== 0) throw new Error(result.stderr);
}

const repo = join(work, "repo");
mkdirSync(repo);
must(repo, "init", "--quiet");
const config = join(repo, ".git/config");
const initial = readFileSync(config, "utf8");
must(
  repo,
  "-c",
  "user.name=t",
  "-c",
  "user.email=t@example.invalid",
  "commit",
  "--quiet",
  "--allow-empty",
  "-m",
  "start",
);
const linked = join(work, "linked");
must(repo, "worktree", "add", "--quiet", "--detach", linked);

async function compare(
  dir: string,
  extra: Record<string, string> = {},
): Promise<{ name: string | undefined; asked: boolean }> {
  const port = fakeProcess(["git"], ({ args }) => {
    const { stdout, stderr, status } = git(dir, args, extra);
    return { stdout, stderr, exitCode: status };
  });
  const name = await originRepositoryName(dir, {
    process: port,
    env: { ...env, ...extra },
    timeoutMs: 10_000,
    maxOutputBytes: 10_000,
  });
  const real = git(dir, ["config", "--get", "remote.origin.url"], extra);
  expect(name).toBe(
    /([^/\\:]+?)(?:\.git)?[/\\]*$/.exec(real.stdout.trim())?.[1],
  );
  return { name, asked: port.runs.length > 0 };
}

const origin = (url: string) => `[remote "origin"]\n\turl = ${url}\n`;
const alpha = origin("https://example.invalid/o/Alpha.git");

test.each([
  ["a plain origin", alpha, "Alpha"],
  ["the last of two URLs", alpha + origin("git@example.invalid:o/B.git"), "B"],
  ["a mixed-case section", alpha.replace("remote", "ReMote"), "Alpha"],
  ["other sections", `# note\n${alpha}; end\n[gc]\n\tauto\n`, "Alpha"],
  [
    "quoted and escaped values of other settings",
    `${alpha}[user]\n\tname = "A \\"B\\" ; C" d\n[gc]\n\tlog = C:\\\\logs\n`,
    "Alpha",
  ],
  ["Windows line ends", alpha.replaceAll("\n", "\r\n"), "Alpha"],
])("%s is read without starting git", async (_, text, name) => {
  writeFileSync(config, initial + text);
  expect(await compare(repo)).toEqual({ name, asked: false });
  expect(await compare(linked)).toEqual({ name, asked: false });
});

test.each([
  ["no origin", "", "Global"],
  ["a differently cased remote", alpha.replace("origin", "Origin"), "Global"],
  [
    "an include",
    `${alpha}[include]\n\tpath = ../../other.gitconfig\n`,
    "Other",
  ],
  [
    "a conditional include",
    `${alpha}[includeIf "gitdir:**"]\n\tpath = ../../other.gitconfig\n`,
    "Other",
  ],
  ["a quoted URL", origin('"https://example.invalid/o/Q.git"'), "Q"],
  ["a trailing comment", origin("https://example.invalid/o/C.git # x"), "C"],
  ["a continued line", origin("https://example.invalid/o/\\\nD.git"), "D"],
  ["a setting on the section line", '[remote "origin"] url = /r/E.git\n', "E"],
  ["the dotted section form", "[remote.origin]\n\turl = /r/F.git\n", "F"],
])("%s is left to git", async (_, text, name) => {
  writeFileSync(
    join(work, "other.gitconfig"),
    origin("https://example.invalid/o/Other.git"),
  );
  writeFileSync(config, initial + text);
  expect(await compare(repo)).toEqual({ name, asked: true });
});

test.each(['"unterminated', "bad\\escape"])(
  "a config git cannot read stays an error: %s",
  async (value) => {
    const accounts = join(repo, ".git/forge/accounts.gitconfig");
    mkdirSync(join(repo, ".git/forge"), { recursive: true });
    const broken = `[user]\n\tname = ${value}\n`;
    writeFileSync(config, initial + alpha + broken);
    await expect(compare(repo)).rejects.toMatchObject({ exitCode: 128 });
    writeFileSync(accounts, broken);
    writeFileSync(
      config,
      `${initial}${alpha}[include]\n\tpath = "forge/accounts.gitconfig"\n`,
    );
    await expect(compare(repo)).rejects.toMatchObject({ exitCode: 128 });
  },
);

test("a nested repository git does not recognize leaves the outer one's name", async () => {
  writeFileSync(config, initial + alpha);
  const inner = join(repo, "inner");
  mkdirSync(inner);
  must(inner, "init", "--quiet");
  must(inner, "remote", "add", "origin", "https://example.invalid/o/Inner.git");
  expect(await compare(inner)).toEqual({ name: "Inner", asked: false });
  writeFileSync(join(inner, ".git/HEAD"), "");
  expect(await compare(inner)).toEqual({ name: "Alpha", asked: true });
});

test("settings passed through the environment are left to git", async () => {
  writeFileSync(config, initial + alpha);
  expect(
    await compare(repo, {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "remote.origin.url",
      GIT_CONFIG_VALUE_0: "https://example.invalid/o/Env.git",
    }),
  ).toEqual({ name: "Env", asked: true });
});

test("Forge's own accounts include needs git only when it names a remote", async () => {
  const accounts = join(repo, ".git/forge/accounts.gitconfig");
  mkdirSync(join(repo, ".git/forge"), { recursive: true });
  writeFileSync(accounts, "[user]\n\tname = t\n");
  writeFileSync(
    config,
    `${initial}${alpha}[include]\n\tpath = "forge/accounts.gitconfig"\n`,
  );
  expect(await compare(repo)).toEqual({ name: "Alpha", asked: false });
  appendFileSync(accounts, origin("https://example.invalid/o/Account.git"));
  expect(await compare(repo)).toEqual({ name: "Account", asked: true });
});

test("a worktree's own config is left to git", async () => {
  writeFileSync(config, initial + alpha);
  must(repo, "config", "extensions.worktreeConfig", "true");
  must(
    linked,
    "config",
    "--worktree",
    "remote.origin.url",
    "https://example.invalid/o/Own.git",
  );
  expect(await compare(linked)).toEqual({ name: "Own", asked: true });
  expect(await compare(repo)).toEqual({ name: "Alpha", asked: true });
});
