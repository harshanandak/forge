import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { command, systemEnvironment } from "./command.mjs";
import { recordFinding } from "./findings.mjs";
import * as io from "./io.mjs";
import { absolutePath, repoPattern } from "./manifest.mjs";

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

export function gitLayout(repo, owner) {
  const dotGit = join(repo, ".git");
  const readPointer = (file) =>
    io.readText(file, (entry) => io.trusted(entry, owner));
  const directory = io.readPath(dotGit)?.isDirectory();
  const pointer = directory ? "gitdir: " + dotGit : readPointer(dotGit);
  if (!pointer.startsWith("gitdir: ")) throw new Error("Invalid Git pointer");
  const gitDir = metadataPath(repo, pointer.slice(8), owner);
  const shared = join(gitDir, "commondir");
  if (!io.readPath(shared)) {
    if (!directory && basename(gitDir) === ".git") return null;
    return { gitDir, common: gitDir };
  }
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
  /^(?:core\.(?:logallrefupdates|symlinks|precomposeunicode)|extensions\.worktreeconfig)$/;
const gitFailed = (result) =>
  result.error || result.status !== 0 || result.stderr?.length;
function allowedSetting(key, value) {
  if (key === "core.repositoryformatversion") return /^[01]$/.test(value);
  if (key === "core.bare" || key === "core.ignorecase")
    return value === "false";
  if (key === "core.filemode") return value === "true";
  if (booleanSetting.test(key)) return /^(true|false)$/.test(value);
  if (key === "remote.origin.url") return repoPattern.test(value);
  if (key === "remote.origin.fetch")
    return /^\+?refs\/heads\/[^ :]+:refs\/remotes\/origin\/[^ :]+$/.test(value);
  if (/^branch\..+\.remote$/.test(key)) return value === "origin";
  return /^branch\..+\.merge$/.test(key) && /^refs\/heads\/\S+$/.test(value);
}

function scanConfig(store, name, label, findings, owner, optional = true) {
  const file = join(store, name);
  const path = label + "/" + name;
  const entry = io.readPath(file);
  if (!entry && optional) return;
  if (!entry?.isFile() || !io.trustedDirectPath(file, entry, owner))
    return recordFinding(findings, "git:config-untrusted", path);
  const config = io.readText(file, (stat) => io.trusted(stat, owner));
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
    gitFailed(result) ||
    result.stdout.split("\0").filter(Boolean).some(forbidden)
  )
    recordFinding(findings, "git:config", path);
}

export function scanSystemGit(findings) {
  const result = command("git", ["var", "GIT_CONFIG_SYSTEM"], {
    cwd: "/",
    env: { ...systemEnvironment, GIT_CONFIG_NOSYSTEM: "0" },
  });
  const path = result.stdout?.replace(/\n$/, "");
  if (gitFailed(result) || !absolutePath(path))
    throw new Error("Unknown system Git config");
  for (const file of new Set(["/etc/gitconfig", path]))
    scanConfig(dirname(file), basename(file), "[system git]", findings, 0);
}

function scanInfoAttributes(store, label, owner, findings) {
  const info = join(store, "info");
  const dir = io.readPath(info);
  if (!dir) return;
  if (!dir.isDirectory() || !io.trustedDirectPath(info, dir, owner))
    return recordFinding(findings, "git:attributes-untrusted", label + "/info");
  const file = join(info, "attributes");
  const entry = io.readPath(file);
  if (!entry) return;
  const path = label + "/info/attributes";
  if (!entry.isFile() || !io.trustedDirectPath(file, entry, owner))
    return recordFinding(findings, "git:attributes-untrusted", path);
  if (entry.size !== 0) recordFinding(findings, "git:attributes", path);
}

export function scanGit({ gitDir, common, owner }, findings) {
  const requireTrustedStore = (path, entry) =>
    io.requireTrustedStore(path, owner, entry);
  const stores = new Set([common, gitDir]);
  for (const store of stores) requireTrustedStore(store);
  const worktrees = join(common, "worktrees");
  const siblings = io.readPath(worktrees);
  if (siblings) {
    requireTrustedStore(worktrees, siblings);
    for (const name of readdirSync(worktrees)) {
      const store = join(worktrees, name);
      requireTrustedStore(store);
      stores.add(store);
    }
  }
  for (const file of accountPaths)
    if (io.readPath(join(common, file)))
      recordFinding(findings, "forge:account-file", "[git common dir]/" + file);
  scanConfig(common, "config", "[git common dir]", findings, owner, false);
  for (const store of stores) {
    const label = store === common ? "[git common dir]" : "[git worktrees]";
    scanInfoAttributes(store, label, owner, findings);
    const sidecars = readdirSync(store).filter((name) =>
      /^config(?!$|\.worktree$)/.test(name),
    );
    recordFinding(findings, "git:config-sidecar", label, sidecars.length);
    if (store !== common) scanConfig(store, "config", label, findings, owner);
    scanConfig(store, "config.worktree", label, findings, owner);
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
  const pathsOnDisk = gitLayout(repo, entry.uid);
  if (!pathsOnDisk)
    return recordFinding(
      findings,
      "git:SEPARATE_DOT_GIT_UNSUPPORTED",
      "[checkout]",
    );
  const layout = { ...pathsOnDisk, owner: entry.uid };
  scanGit(layout, findings);
  if (findings.length) return undefined;

  const hasModules = (store) => {
    const path = join(store, "modules");
    const entry = io.readPath(path);
    return entry && (!entry.isDirectory() || readdirSync(path).length > 0);
  };
  if (
    io.readPath(join(repo, ".gitmodules")) ||
    hasModules(layout.gitDir) ||
    hasModules(layout.common)
  ) {
    recordFinding(findings, "git:submodules", "[checkout]");
    return undefined;
  }

  const { uid, gid } = identity;
  const dropRoot = process.getuid() === 0 && uid > 0 && entry.uid === uid;
  const runAs = dropRoot ? { uid, gid } : undefined;
  const safe = runAs ? ["-c", "safe.directory=" + repo] : [];
  const git = (args) =>
    command("git", [...safe, ...args], { cwd: repo, encoding: "buffer" });
  const paths = git([
    "rev-parse",
    "--path-format=absolute",
    "--absolute-git-dir",
    "--git-common-dir",
  ]);
  if (
    gitFailed(paths) ||
    io.decodeText(paths.stdout) !== `${layout.gitDir}\n${layout.common}\n`
  )
    throw new Error("Unverified Git layout");
  const head = git([
    "rev-parse",
    "--verify",
    "--end-of-options",
    "HEAD^{commit}",
  ]);
  if (gitFailed(head)) throw new Error("Unverified Git HEAD");
  const commit = io.decodeText(head.stdout).replace(/\n$/, "");
  return { repo, layout, runAs, commit };
}

const conversionAttributes = new Set(
  "ident filter text eol working-tree-encoding crlf".split(" "),
);

function hasConversionAttributes(result) {
  if (gitFailed(result)) throw new Error("Unverified Git attributes");
  if (!result.stdout) return false;
  const fields = result.stdout.split("\0");
  if (fields.pop() !== "" || fields.length % 3 !== 0)
    throw new Error("Invalid Git attribute output");
  return fields.some(
    (value, i) => i % 3 === 1 && conversionAttributes.has(value),
  );
}

export function verifyCheckout(
  { repo, layout, runAs, commit },
  expected,
  findings,
) {
  if (commit !== expected)
    return recordFinding(findings, "git:COMMIT_MISMATCH", "[checkout]");
  const git = (args, input, encoding = "utf8") =>
    command("git", args, {
      ...runAs,
      cwd: repo,
      input,
      encoding,
      env: {
        ...systemEnvironment,
        GIT_DIR: layout.gitDir,
        GIT_COMMON_DIR: layout.common,
        GIT_WORK_TREE: repo,
      },
    });
  const replacements = git([
    "for-each-ref",
    "--format=%(refname)",
    "refs/replace",
  ]);
  if (gitFailed(replacements))
    throw new Error("Unverified Git replacement refs");
  if (replacements.stdout)
    return recordFinding(findings, "git:replace-refs", "[checkout]");
  const index = git(["ls-files", "-v", "--stage", "-z"]);
  const tree = git(["ls-tree", "-r", "-z", commit]);
  if (gitFailed(index) || gitFailed(tree))
    throw new Error("Unverified Git tree or index");
  const indexEntries = index.stdout.split("\0");
  if (
    indexEntries.some((entry) => /^. 160000 /.test(entry)) ||
    tree.stdout.split("\0").some((entry) => entry.startsWith("160000 "))
  )
    return recordFinding(findings, "git:submodules", "[checkout]");
  const paths = git(["ls-files", "-z"], undefined, "buffer");
  if (gitFailed(paths)) throw new Error("Unverified Git paths");
  const attrQuery = ["check-attr", "--all", "--stdin", "-z"];
  for (const source of [[`--source=${commit}`], []])
    if (hasConversionAttributes(git([...attrQuery, ...source], paths.stdout)))
      return recordFinding(findings, "git:attributes", "[checkout]");
  const status = git([
    "status",
    "--porcelain",
    "--ignored",
    "--untracked-files=all",
    "--ignore-submodules=none",
  ]);
  if (gitFailed(status)) throw new Error("Unverified Git checkout");
  if (status.stdout || indexEntries.some((entry) => /^[a-zS] /.test(entry)))
    recordFinding(findings, "git:CHECKOUT_DIRTY", "[checkout]");
}
