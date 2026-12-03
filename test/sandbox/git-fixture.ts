import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture } from "./fixture.ts";

export function cloneFixture(keepDefault = false) {
  const box = fixture();
  const { dir, repo, env, manifest } = box;
  const source = join(dir, "source");
  function git(cwd: string, ...args: string[]) {
    const result = spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      env: {
        ...env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
      },
    });
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  }
  git(dir, "init", source);
  mkdirSync(join(source, ".forge"));
  writeFileSync(
    join(source, ".forge", "config.yaml"),
    "schemaVersion: forge.config/1\nblocks:\n  accounts:\n    source:\n      builtin: forge/accounts\n",
  );
  git(source, "add", ".forge/config.yaml");
  git(
    source,
    "-c",
    "user.name=Sandbox Test",
    "-c",
    "user.email=sandbox@example.test",
    "commit",
    "-m",
    "Enable the Forge accounts block",
  );
  git(dir, "clone", "--quiet", "--no-local", source, repo);
  git(repo, "remote", "set-url", "origin", manifest.repo.url);
  if (!keepDefault) git(repo, "config", "--unset-all", "core.filemode");
  manifest.repo.commit = git(repo, "rev-parse", "HEAD");
  writeFileSync(box.manifestPath, JSON.stringify(manifest));
  return { ...box, git, common: join(repo, ".git") };
}
