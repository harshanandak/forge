import { expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { classifyChangeManifest } from "../../tools/ci/change-scope.ts";
import { NO_BACKGROUND_WORKTREE_PRUNE } from "../support/git-history.ts";

function makeRepo(files: Record<string, string>) {
  const work = mkdtempSync(join(tmpdir(), "forge-affected-fallback-"));
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), content);
  };
  const git = (...args: string[]) =>
    execFileSync("git", [...NO_BACKGROUND_WORKTREE_PRUNE, ...args], {
      cwd: work,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: join(work, "absent-gitconfig"),
      },
      timeout: 30_000,
      windowsHide: true,
    }).trim();
  const commit = (message: string) => {
    git("add", ".");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      message,
    );
    return git("rev-parse", "HEAD");
  };
  for (const [path, content] of Object.entries(files)) write(path, content);
  git("init", "--template=", "--initial-branch=main");
  const baseSha = commit("base");
  return {
    work,
    baseSha,
    write,
    commit,
    cleanup: () => rmSync(work, { recursive: true, force: true }),
  };
}

test("batches dependency blob reads when the tree exceeds the 16 MiB git buffer", async () => {
  const files: Record<string, string> = {
    "src/blocks/work/entry.ts": "export const value = 1;\n",
    "test/blocks/work/entry.test.ts":
      'import { value } from "../../../src/blocks/work/entry.ts";\nexport const seen = value;\n',
    "test/blocks/board/other.test.ts": "export const other = 2;\n",
  };
  for (let index = 0; index < 20; index++) {
    files[`src/blocks/work/blob-${index}.ts`] =
      `export const blob${index} = "${String(index).padStart(2, "0")}${"x".repeat(900_000)}";\n`;
  }
  const repo = makeRepo(files);
  try {
    repo.write("src/blocks/work/entry.ts", "export const value = 2;\n");
    const headSha = repo.commit("update work entry");
    const manifest = await classifyChangeManifest(
      {
        event: "pull_request",
        testedSha: headSha,
        baseSha: repo.baseSha,
        headSha,
        commentGuardPaths: ["tools/checks"],
        selectAffected: true,
      },
      repo.work,
    );
    expect(manifest.linuxMode).toBe("affected");
    expect(manifest.tests).toEqual(["test/blocks/work/entry.test.ts"]);
    expect(manifest.reasons).toContain("affected-consumers");
  } finally {
    repo.cleanup();
  }
}, 60_000);

test("unresolved dynamic load falls back to all tests and reports the file and reason", async () => {
  const repo = makeRepo({
    "src/blocks/work/entry.ts": "export const value = 1;\n",
    "test/blocks/work/entry.test.ts":
      "export const load = (name: string) => import(name);\n",
    "test/blocks/board/other.test.ts": "export const other = 2;\n",
  });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    repo.write("src/blocks/work/entry.ts", "export const value = 2;\n");
    const headSha = repo.commit("update work entry");
    const manifest = await classifyChangeManifest(
      {
        event: "pull_request",
        testedSha: headSha,
        baseSha: repo.baseSha,
        headSha,
        commentGuardPaths: ["tools/checks"],
        selectAffected: true,
      },
      repo.work,
    );
    expect(manifest.linuxMode).toBe("all");
    expect(manifest.tests).toEqual([
      "test/blocks/board/other.test.ts",
      "test/blocks/work/entry.test.ts",
    ]);
    expect(manifest.reasons).toContain("dependency-inventory-uncertain");
    expect(manifest.reasons).toContain(
      "fallback-detail:base:nonliteral-module@test/blocks/work/entry.test.ts",
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        "dependency-inventory-uncertain: base:nonliteral-module@test/blocks/work/entry.test.ts",
      ),
    );
  } finally {
    warn.mockRestore();
    repo.cleanup();
  }
}, 30_000);

test("unowned or shared change fallback names the rule and example file", async () => {
  const repo = makeRepo({
    "src/assembly/providers.ts": "export const provider = 1;\n",
    "test/blocks/work/entry.test.ts": "export const value = 1;\n",
  });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    repo.write("src/assembly/providers.ts", "export const provider = 2;\n");
    const headSha = repo.commit("update assembly");
    const manifest = await classifyChangeManifest(
      {
        event: "pull_request",
        testedSha: headSha,
        baseSha: repo.baseSha,
        headSha,
        commentGuardPaths: ["tools/checks"],
        selectAffected: true,
      },
      repo.work,
    );
    expect(manifest.linuxMode).toBe("all");
    expect(manifest.reasons).toContain("unowned-or-shared-change");
    expect(manifest.reasons).toContain(
      "fallback-detail:src/assembly/providers.ts",
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        "unowned-or-shared-change: src/assembly/providers.ts",
      ),
    );
  } finally {
    warn.mockRestore();
    repo.cleanup();
  }
}, 30_000);
