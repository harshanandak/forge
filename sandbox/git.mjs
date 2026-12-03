import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { command, readPath, readText } from "./io.mjs";
import { repoPattern } from "./manifest.mjs";

const MARK = "# forge accounts owned include";
const OWNED = "forge/accounts.gitconfig";
const accountPaths = [
  OWNED,
  "forge/accounts.applied.json",
  "forge/accounts.apply.lock",
];

function gitDirAt(base, path) {
  const target = path.replace(/\r?\n$/, "");
  if (!target || /[\r\n]/.test(target))
    throw new Error("Invalid Git directory");
  return realpathSync.native(isAbsolute(target) ? target : base + "/" + target);
}

function gitLayout(repo) {
  const dotGit = join(repo, ".git");
  if (readPath(dotGit)?.isDirectory() && !readPath(join(dotGit, "commondir")))
    return { gitDir: dotGit, common: dotGit };
  const pointer = readText(dotGit);
  if (!pointer.startsWith("gitdir: ")) throw new Error("Invalid Git pointer");
  const gitDir = gitDirAt(repo, pointer.slice(8));
  const shared = join(gitDir, "commondir");
  if (!readPath(shared) && basename(gitDir) !== ".git")
    return { gitDir, common: gitDir };
  const common = gitDirAt(gitDir, readText(shared));
  if (
    dirname(gitDir) !== join(common, "worktrees") ||
    gitDirAt(gitDir, readText(join(gitDir, "gitdir"))) !== dotGit
  )
    throw new Error("Invalid linked checkout");
  return { gitDir, common };
}

function allowedSetting(key, value) {
  if (key === "core.repositoryformatversion") return /^[01]$/.test(value);
  if (key === "core.bare") return value === "false";
  if (
    /^core\.(filemode|logallrefupdates|ignorecase|symlinks|precomposeunicode)$/.test(
      key,
    ) ||
    key === "extensions.worktreeconfig"
  )
    return /^(true|false)$/.test(value);
  if (key === "remote.origin.url") return repoPattern.test(value);
  if (key === "remote.origin.fetch")
    return /^\+?refs\/heads\/[^ :]+:refs\/remotes\/origin\/[^ :]+$/.test(value);
  if (/^branch\..+\.remote$/.test(key)) return value === "origin";
  return /^branch\..+\.merge$/.test(key) && /^refs\/heads\/\S+$/.test(value);
}

function scanConfig(file, path, required, findings) {
  if (!readPath(file) && !required) return;
  const config = readText(file);
  const result = command(
    "git",
    ["config", "--null", "--no-includes", "--file", "-", "--list"],
    { cwd: "/", input: config },
  );
  const rows =
    result.status === 0 ? result.stdout.split("\0").filter(Boolean) : [];
  if (config.includes(MARK))
    findings.push({ kind: "forge:account-include", path });
  else if (
    result.status !== 0 ||
    rows.some((row) => {
      const at = row.indexOf("\n");
      return at < 0 || !allowedSetting(row.slice(0, at), row.slice(at + 1));
    })
  )
    findings.push({ kind: "git:config", path });
}

export function scanGit({ gitDir, common }, findings) {
  for (const file of accountPaths) {
    if (readPath(join(common, file)))
      findings.push({
        kind: "forge:account-file",
        path: "[git common dir]/" + file,
      });
  }
  scanConfig(join(common, "config"), "[git common dir]/config", true, findings);
  const stores = new Set([common, gitDir]);
  const worktrees = join(common, "worktrees");
  if (readPath(worktrees)) {
    if (!readPath(worktrees).isDirectory())
      throw new Error("Invalid Git worktree directory");
    for (const item of readdirSync(worktrees, { withFileTypes: true })) {
      if (!item.isDirectory()) throw new Error("Invalid Git worktree entry");
      stores.add(join(worktrees, item.name));
    }
  }
  for (const store of stores) {
    const label =
      store === common
        ? "[git common dir]"
        : "[git common dir]/worktrees/" + basename(store);
    scanConfig(
      join(store, "config.worktree"),
      label + "/config.worktree",
      false,
      findings,
    );
  }
}

export function checkoutStamp(repo, common) {
  const files = [...new Set([repo, common])];
  const seen = new Set();
  const rows = [];
  for (const path of files) {
    if (seen.has(path)) continue;
    seen.add(path);
    const st = lstatSync(path, { bigint: true });
    rows.push(
      [
        path,
        st.dev,
        st.ino,
        st.mode,
        st.uid,
        st.gid,
        st.size,
        st.mtimeNs,
        st.ctimeNs,
      ].map(String),
    );
    if (st.isDirectory())
      files.push(
        ...readdirSync(path)
          .sort()
          .map((name) => join(path, name)),
      );
  }
  return JSON.stringify(rows);
}

export function inspectGit(path, identity, findings) {
  if (!readPath(path)) return undefined;
  const repo = realpathSync.native(path);
  const layout = gitLayout(repo);
  scanGit(layout, findings);
  if (findings.length) return undefined;

  const runAs =
    process.getuid() === 0 &&
    identity.uid > 0 &&
    readPath(repo).uid === identity.uid
      ? { uid: identity.uid, gid: identity.gid }
      : undefined;
  const safe = runAs ? ["-c", "safe.directory=" + repo] : [];
  const result = command(
    "git",
    [
      ...safe,
      "rev-parse",
      "--path-format=absolute",
      "--absolute-git-dir",
      "--git-common-dir",
    ],
    { cwd: repo, encoding: "buffer" },
  );
  if (
    result.status !== 0 ||
    new TextDecoder("utf-8", { fatal: true }).decode(result.stdout) !==
      layout.gitDir + "\n" + layout.common + "\n"
  ) {
    findings.push({ kind: "git:UNINSPECTABLE", path: "[checkout]" });
    return undefined;
  }
  return { repo, layout, runAs };
}
