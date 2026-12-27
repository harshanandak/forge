import { afterEach, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { cleanFixtures, fixture, marker, sandboxUrl } from "./fixture.ts";
import { cloneFixture } from "./git-fixture.ts";

const linux = test.skipIf(process.platform !== "linux");
afterEach(cleanFixtures);

const script =
  'import {inspectGit} from "' +
  sandboxUrl +
  'git.mjs"; const findings=[]; try { inspectGit(process.argv[1], {uid:65534,gid:65534},findings); } catch (error) { if (error.code === "ERR_ENCODING_INVALID_ENCODED_DATA") process.exit(40); findings.push({kind:"git:UNINSPECTABLE",path:"[checkout]",count:1}); } console.log(JSON.stringify(findings));';

function inspect(box: ReturnType<typeof fixture>, repo = box.repo, setup = "") {
  const result = box.runNode([
    "--input-type=module",
    "-e",
    setup + script,
    repo,
  ]);
  expect(result.status).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.stdout).not.toContain(marker);
  expect(result.stdout).not.toContain(box.dir);
  return JSON.parse(result.stdout) as {
    kind: string;
    path: string;
    count: number;
  }[];
}

linux(
  "Git inspection allows clean clones and separate Git metadata",
  () => {
    const box = cloneFixture();
    expect(inspect(box)).toEqual([]);
    const separate = join(box.dir, "metadata");
    renameSync(box.common, separate);
    writeFileSync(box.common, "gitdir: " + separate + "\n");
    expect(inspect(box)).toEqual([]);
    const other = fixture();
    mkdirSync(other.repo);
    writeFileSync(
      join(other.repo, ".git"),
      "gitdir: " + cloneFixture().common + "\n",
    );
    expect(inspect(other)).toEqual([
      {
        kind: "git:SEPARATE_DOT_GIT_UNSUPPORTED",
        path: "[checkout]",
        count: 1,
      },
    ]);
  },
  30_000,
);

linux(
  "Git inspection refuses settings outside the allowlist",
  () => {
    for (const [key, value] of [
      ["http.proxy", "https://" + marker + "@github.com"],
      ["credential.helper", "store --file custom-location"],
      ["author.email", "fixture@example.test"],
      ["include.path", "other-config"],
      [
        "remote.origin.url",
        "https://" + marker + "@github.com/harshanandak/forge.git",
      ],
    ] as const) {
      const box = cloneFixture();
      box.git(box.repo, "config", key, value);
      expect(inspect(box)).toEqual([
        { kind: "git:config", path: "[git common dir]/config", count: 1 },
      ]);
    }
  },
  30_000,
);

linux(
  "Git inspection reports sibling worktree configuration and shared account files",
  () => {
    const box = cloneFixture();
    const sibling = join(box.dir, marker);
    box.git(box.repo, "worktree", "add", "--detach", sibling);
    box.git(box.repo, "config", "extensions.worktreeConfig", "true");
    expect(inspect(box)).toEqual([]);
    writeFileSync(
      join(box.common, "worktrees", marker, "config.worktree"),
      "[http]\n extraheader = Authorization: fixture\n",
    );
    expect(inspect(box)).toEqual([
      {
        kind: "git:config",
        path: "[git worktrees]/config.worktree",
        count: 1,
      },
    ]);
    mkdirSync(join(box.common, "forge"));
    const accountFiles = [
      "forge/accounts.gitconfig",
      "forge/accounts.applied.json",
      "forge/accounts.apply.lock",
    ];
    for (const file of accountFiles)
      writeFileSync(join(box.common, file), "fixture");
    appendFileSync(
      join(box.common, "config"),
      '# forge accounts owned include\n[include]\n path = "forge/accounts.gitconfig"\n',
    );
    const findings = inspect(box, sibling);
    const paths = findings.map(({ path }) => path);
    for (const file of [...accountFiles, "config"])
      expect(paths).toContain("[git common dir]/" + file);
    expect(findings).toContainEqual({
      kind: "forge:account-include",
      path: "[git common dir]/config",
      count: 1,
    });

    const worktree = join(box.common, "worktrees", marker);
    const backlink = join(worktree, "gitdir");
    const original = readFileSync(backlink);
    writeFileSync(backlink, join(box.repo, ".git") + "\n");
    const unrelated = [
      { kind: "git:UNINSPECTABLE", path: "[checkout]", count: 1 },
    ];
    expect(inspect(box, sibling)).toEqual(unrelated);
    writeFileSync(backlink, original);
    writeFileSync(join(worktree, "commondir"), box.dir + "\n");
    expect(inspect(box, sibling)).toEqual(unrelated);
  },
  30_000,
);

linux(
  "Git inspection refuses untrusted paths to linked worktree common metadata",
  () => {
    const box = cloneFixture();
    const sibling = join(box.dir, "linked");
    box.git(box.repo, "worktree", "add", "--detach", sibling);
    expect(inspect(box, sibling)).toEqual([]);
    const gitDir = join(box.common, "worktrees", "linked");
    const writable = join(gitDir, "writable");
    mkdirSync(writable);
    chmodSync(writable, 0o777);
    writeFileSync(join(gitDir, "commondir"), "writable/../../..\n");
    appendFileSync(
      join(box.common, "config"),
      "[user]\n email = fixture@example.test\n",
    );
    expect(inspect(box, sibling)).toEqual([
      { kind: "git:UNINSPECTABLE", path: "[checkout]", count: 1 },
    ]);
  },
  30_000,
);

linux(
  "Git config parse failures refuse before rev-parse",
  () => {
    const box = cloneFixture();
    const invoked = join(box.dir, "rev-parse-invocation");
    const setup =
      'const {createRequire,syncBuiltinESMExports}=await import("node:module");const require=createRequire(import.meta.url);' +
      'const fs=require("node:fs");const child=require("node:child_process");const spawn=child.spawnSync;' +
      `child.spawnSync=(name,args,...rest)=>{if(args.includes("rev-parse"))fs.writeFileSync(${JSON.stringify(invoked)},"");return spawn(name,args,...rest);};syncBuiltinESMExports();`;
    writeFileSync(join(box.common, "config"), "[unterminated\n");
    expect(inspect(box, box.repo, setup)).toEqual([
      { kind: "git:config", path: "[git common dir]/config", count: 1 },
    ]);
    expect(existsSync(invoked)).toBe(false);
  },
  30_000,
);

linux(
  "Git inspection refuses checkout aliases and malformed pointers",
  () => {
    const box = cloneFixture();
    const actual = join(box.dir, "actual");
    mkdirSync(join(actual, "child"), { recursive: true });
    renameSync(box.repo, join(actual, "repo"));
    symlinkSync(join(actual, "child"), join(box.dir, "alias"));
    mkdirSync(join(actual, "repo", ".git", "forge"));
    writeFileSync(
      join(actual, "repo", ".git", "forge", "accounts.apply.lock"),
      "",
    );
    expect(inspect(box, box.dir + "/alias/../repo")).toEqual([
      { kind: "git:UNINSPECTABLE", path: "[checkout]", count: 1 },
    ]);
    mkdirSync(box.repo);
    writeFileSync(
      join(box.repo, ".git"),
      Buffer.concat([Buffer.from("gitdir: /"), Buffer.from([255])]),
    );
    expect(
      box.runNode(["--input-type=module", "-e", script, box.repo]).status,
    ).toBe(40);
  },
  30_000,
);

linux(
  "Git inspection refuses config sidecars without reading them",
  () => {
    const box = cloneFixture();
    for (const name of ["config.lock", "config.worktree.lock", "config.backup"])
      writeFileSync(join(box.common, name), marker);
    expect(inspect(box)).toEqual([
      { kind: "git:config-sidecar", path: "[git common dir]", count: 3 },
    ]);
  },
  30_000,
);

linux(
  "checkout metadata detects rewrites in the checkout and external Git directory",
  () => {
    const box = cloneFixture();
    const common = join(box.dir, "external-metadata");
    renameSync(box.common, common);
    const code =
      'import {checkoutStamp} from "' +
      sandboxUrl +
      'git.mjs"; import {writeFileSync} from "node:fs"; const [repo,common]=process.argv.slice(1);' +
      'for(const file of [repo+"/.forge/config.yaml",common+"/config"]){const before=checkoutStamp(repo,common);writeFileSync(file,"fixture");if(before===checkoutStamp(repo,common))process.exit(1);}';
    expect(
      box.runNode(["--input-type=module", "-e", code, box.repo, common]).status,
    ).toBe(0);
  },
  30_000,
);
