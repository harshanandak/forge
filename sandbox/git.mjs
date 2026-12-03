import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { command } from "./command.mjs";
import { recordFinding } from "./findings.mjs";
import * as io from "./io.mjs";
import { repoPattern } from "./manifest.mjs";

const MARK = "# forge accounts owned include";
const OWNED = "forge/accounts.gitconfig";
const accountPaths = [
  OWNED,
  "forge/accounts.applied.json",
  "forge/accounts.apply.lock",
];

function metadataPath(base, path, owner) {
  const target = path.replace(/\r?\n$/, "");
  const raw = isAbsolute(target) ? target : base + "/" + target;
  const direct = resolve(raw);
  const entry = io.readPath(raw);
  if (
    !target ||
    /[\r\n]/.test(target) ||
    !entry ||
    entry.isSymbolicLink() ||
    !io.trustedPath(raw, entry) ||
    (raw !== direct && realpathSync.native(raw) !== direct) ||
    !io.trustedDirectPath(direct, entry, owner)
  )
    throw new Error("Invalid Git directory");
  return direct;
}

function gitLayout(repo, owner) {
  const dotGit = join(repo, ".git");
  const readPointer = (file) =>
    io.readText(file, (entry) => io.trusted(entry, owner));
  const directory = io.readPath(dotGit)?.isDirectory();
  const pointer = directory ? "gitdir: " + dotGit : readPointer(dotGit);
  if (!pointer.startsWith("gitdir: ")) throw new Error("Invalid Git pointer");
  const gitDir = metadataPath(repo, pointer.slice(8), owner);
  const shared = join(gitDir, "commondir");
  if (!io.readPath(shared) && (directory || basename(gitDir) !== ".git"))
    return { gitDir, common: gitDir };
  const common = metadataPath(gitDir, readPointer(shared), owner);
  const backlink = readPointer(join(gitDir, "gitdir"));
  if (
    dirname(gitDir) !== join(common, "worktrees") ||
    metadataPath(gitDir, backlink, owner) !== dotGit
  )
    throw new Error("Invalid linked checkout");
  return { gitDir, common };
}

const booleanSetting =
  /^(?:core\.(?:filemode|logallrefupdates|ignorecase|symlinks|precomposeunicode)|extensions\.worktreeconfig)$/;
function allowedSetting(key, value) {
  if (key === "core.repositoryformatversion") return /^[01]$/.test(value);
  if (key === "core.bare") return value === "false";
  if (booleanSetting.test(key)) return /^(true|false)$/.test(value);
  if (key === "remote.origin.url") return repoPattern.test(value);
  if (key === "remote.origin.fetch")
    return /^\+?refs\/heads\/[^ :]+:refs\/remotes\/origin\/[^ :]+$/.test(value);
  if (/^branch\..+\.remote$/.test(key)) return value === "origin";
  return /^branch\..+\.merge$/.test(key) && /^refs\/heads\/\S+$/.test(value);
}

function scanConfig(store, name, label, findings) {
  const file = join(store, name);
  const path = label + "/" + name;
  if (name === "config.worktree" && !io.readPath(file)) return;
  const config = io.readText(file);
  if (config.includes(MARK))
    return recordFinding(findings, "forge:account-include", path);
  const result = command(
    "git",
    ["config", "--null", "--no-includes", "--file", "-", "--list"],
    { cwd: "/", input: config },
  );
  const forbidden = (row) => {
    const at = row.indexOf("\n");
    return at < 0 || !allowedSetting(row.slice(0, at), row.slice(at + 1));
  };
  if (
    result.status !== 0 ||
    result.stdout.split("\0").filter(Boolean).some(forbidden)
  )
    recordFinding(findings, "git:config", path);
}

export function scanGit({ gitDir, common }, findings) {
  for (const file of accountPaths)
    if (io.readPath(join(common, file)))
      recordFinding(findings, "forge:account-file", "[git common dir]/" + file);
  scanConfig(common, "config", "[git common dir]", findings);
  const stores = new Set([common, gitDir]);
  const worktrees = join(common, "worktrees");
  const siblings = io.readPath(worktrees);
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
    const sidecars = readdirSync(store).filter((name) =>
      /^config(?!$|\.worktree$)/.test(name),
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
  const entry = io.readPath(repo);
  if (!entry) return undefined;
  if (!entry.isDirectory() || !io.trustedDirectPath(repo, entry))
    throw new Error("Untrusted checkout");
  const layout = gitLayout(repo, entry.uid);
  scanGit(layout, findings);
  if (findings.length) return undefined;

  const { uid, gid } = identity;
  const dropRoot = process.getuid() === 0 && uid > 0 && entry.uid === uid;
  const runAs = dropRoot ? { uid, gid } : undefined;
  const pathQuery =
    "rev-parse --path-format=absolute --absolute-git-dir --git-common-dir";
  const args = pathQuery.split(" ");
  if (runAs) args.unshift("-c", "safe.directory=" + repo);
  const result = command("git", args, { cwd: repo, encoding: "buffer" });
  if (
    result.status !== 0 ||
    io.decodeText(result.stdout) !== `${layout.gitDir}\n${layout.common}\n`
  )
    throw new Error("Unverified Git layout");
  return { repo, layout, runAs };
}
