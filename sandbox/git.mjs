import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { command } from "./command.mjs";
import { recordFinding } from "./findings.mjs";
import { readPath, readText, trustedDirectPath } from "./io.mjs";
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

function scanConfig(store, name, label, findings) {
  const file = join(store, name);
  const path = label + "/" + name;
  if (name === "config.worktree" && !readPath(file)) return;
  const config = readText(file);
  if (config.includes(MARK))
    return recordFinding(findings, "forge:account-include", path);
  const result = command(
    "git",
    ["config", "--null", "--no-includes", "--file", "-", "--list"],
    { cwd: "/", input: config },
  );
  if (
    result.status !== 0 ||
    result.stdout
      .split("\0")
      .filter(Boolean)
      .some((row) => {
        const at = row.indexOf("\n");
        return at < 0 || !allowedSetting(row.slice(0, at), row.slice(at + 1));
      })
  )
    recordFinding(findings, "git:config", path);
}

export function scanGit({ gitDir, common }, findings) {
  for (const file of accountPaths) {
    if (readPath(join(common, file)))
      recordFinding(findings, "forge:account-file", "[git common dir]/" + file);
  }
  scanConfig(common, "config", "[git common dir]", findings);
  const stores = new Set([common, gitDir]);
  const worktrees = join(common, "worktrees");
  const siblings = readPath(worktrees);
  if (siblings && !siblings.isDirectory())
    throw new Error("Invalid Git worktree directory");
  for (const item of siblings
    ? readdirSync(worktrees, { withFileTypes: true })
    : []) {
    if (!item.isDirectory()) throw new Error("Invalid Git worktree entry");
    stores.add(join(worktrees, item.name));
  }
  for (const store of stores) {
    const label = store === common ? "[git common dir]" : "[git worktrees]";
    const sidecars = readdirSync(store).filter(
      (name) =>
        name.startsWith("config") &&
        !["config", "config.worktree"].includes(name),
    );
    recordFinding(findings, "git:config-sidecar", label, sidecars.length);
    scanConfig(store, "config.worktree", label, findings);
  }
}

export function checkoutStamp(repo, common) {
  const files = new Set([repo, common]);
  const rows = [];
  const metadata = "dev ino mode uid gid size mtimeNs ctimeNs".split(" ");
  for (const path of files) {
    const st = lstatSync(path, { bigint: true });
    rows.push([path, ...metadata.map((key) => String(st[key]))]);
    if (st.isDirectory())
      for (const name of readdirSync(path).sort()) files.add(join(path, name));
  }
  return JSON.stringify(rows);
}

export function inspectGit(repo, identity, findings) {
  const entry = readPath(repo);
  if (!entry) return undefined;
  if (!entry.isDirectory() || !trustedDirectPath(repo, entry))
    throw new Error("Untrusted checkout");
  const layout = gitLayout(repo);
  scanGit(layout, findings);
  if (findings.length) return undefined;

  const dropRoot =
    process.getuid() === 0 && identity.uid > 0 && entry.uid === identity.uid;
  const runAs = dropRoot ? { uid: identity.uid, gid: identity.gid } : undefined;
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
    result.status === 0 &&
    new TextDecoder("utf-8", { fatal: true }).decode(result.stdout) ===
      `${layout.gitDir}\n${layout.common}\n`
  )
    return { repo, layout, runAs };
  recordFinding(findings, "git:UNINSPECTABLE", "[checkout]");
}
