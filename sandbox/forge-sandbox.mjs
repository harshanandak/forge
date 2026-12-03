#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import {
  chownSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

const MARK = "# forge accounts owned include";
const OWNED = "forge/accounts.gitconfig";
const accountPaths = [
  OWNED,
  "forge/accounts.applied.json",
  "forge/accounts.apply.lock",
];
const tokenNames = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
];
const defaultManifest = "/etc/forge-sandbox/manifest.json";

const limit = 1024 * 1024;
const systemPath = "/usr/local/bin:/usr/bin:/bin";
const guardCodes = new Set([
  "ACCOUNT_UNBOUND",
  "ACCOUNT_INTEGRITY",
  "ACCOUNT_HOST_UNSUPPORTED",
  "ACCOUNT_UNAVAILABLE",
  "UNAVAILABLE",
  "UNKNOWN_COMMAND",
  "INPUT_INVALID",
  "CONTEXT_MISSING",
]);
const shellFiles = new Set([".bashrc", ".bash_logout", ".profile", ".zshrc"]);
const namePattern = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const versionPattern =
  /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const repoPattern =
  /^https:\/\/github\.com\/[A-Za-z0-9-]+\/(?!\.{1,2}\/?$)[A-Za-z0-9_.-]+\/?$/;

const object = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const textMatches = (value, pattern) =>
  typeof value === "string" && pattern.test(value);
const absolutePath = (value) =>
  typeof value === "string" &&
  isAbsolute(value) &&
  Array.from(value).every((character) => {
    const code = character.charCodeAt(0);
    return code > 31 && code !== 127;
  });
const readPath = (path) => lstatSync(path, { throwIfNoEntry: false });

function readText(path, checkMode = false) {
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > limit ||
      (checkMode && (stat.mode & 0o022) !== 0)
    ) {
      throw new Error("Unsafe file");
    }
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length !== stat.size)
      throw new Error("File size changed during inspection");
    return new TextDecoder("utf-8", { fatal: true }).decode(
      bytes.subarray(0, length),
    );
  } finally {
    closeSync(fd);
  }
}

function loadManifest(path) {
  const manifest = JSON.parse(readText(path, true));
  if (!object(manifest)) throw new Error("Manifest must be an object");
  const { schemaVersion, id, user, forge, launcher, repo, account } = manifest;
  const names = launcher?.names;
  const valid =
    schemaVersion === "forge.sandbox/1" &&
    textMatches(id, namePattern) &&
    textMatches(user, /^[A-Za-z_][A-Za-z0-9_.-]*[$]?$/) &&
    object(forge) &&
    textMatches(forge.version, versionPattern) &&
    textMatches(forge.integrity, /^sha512-.+$/) &&
    object(launcher) &&
    absolutePath(launcher.prefix) &&
    absolutePath(launcher.bin) &&
    Array.isArray(names) &&
    names.length > 0 &&
    names.every((name) => textMatches(name, namePattern)) &&
    new Set(names).size === names.length &&
    object(repo) &&
    textMatches(repo.url, repoPattern) &&
    absolutePath(repo.dir) &&
    (repo.cloneAt === "image" || repo.cloneAt === "boot") &&
    object(account) &&
    textMatches(account.login, /^[A-Za-z0-9-]+$/) &&
    absolutePath(account.approvalFile);
  if (!valid) throw new Error("Manifest fields are invalid");
  return manifest;
}

function command(executable, args, options) {
  return spawnSync(executable, args, {
    encoding: "utf8",
    ...options,
    maxBuffer: limit,
    timeout: 30_000,
    stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
}

function accountGuard(launcher, repo, identity, env) {
  const temp = mkdtempSync(join(tmpdir(), "forge-sandbox-seal-"));
  try {
    if (identity) chownSync(temp, identity.uid, identity.gid);
    const result = command(
      launcher.bin + "/" + launcher.names[0],
      ["accounts", "check", "--json"],
      {
        ...identity,
        cwd: repo,
        env: {
          ...env,
          HOME: temp,
          FORGE_DEVICE_ROOT: temp,
          XDG_CONFIG_HOME: temp,
          XDG_STATE_HOME: temp,
          XDG_CACHE_HOME: temp,
          TMPDIR: temp,
        },
      },
    );
    if (result.error || result.signal) return "UNAVAILABLE";
    let message;
    try {
      message = JSON.parse(result.stdout);
    } catch {
      return "INVALID_RESPONSE";
    }
    const code = message?.error?.code;
    if (result.status > 0 && message?.ok === false && guardCodes.has(code))
      return code;
    return "UNEXPECTED_RESULT";
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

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

function scanConfig(env, file, path, required, findings) {
  if (!readPath(file) && !required) return;
  const config = readText(file);
  const result = command(
    "git",
    ["config", "--null", "--no-includes", "--file", "-", "--list"],
    { cwd: "/", env, input: config },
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

function scanGit(env, { gitDir, common }, findings) {
  for (const file of accountPaths) {
    if (readPath(join(common, file)))
      findings.push({
        kind: "forge:account-file",
        path: "[git common dir]/" + file,
      });
  }
  scanConfig(
    env,
    join(common, "config"),
    "[git common dir]/config",
    true,
    findings,
  );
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
      env,
      join(store, "config.worktree"),
      label + "/config.worktree",
      false,
      findings,
    );
  }
}

function checkoutStamp(repo, common) {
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

function inspectClone(manifest, identity, env, findings) {
  if (!readPath(manifest.repo.dir)) return;
  const repo = realpathSync.native(manifest.repo.dir);
  const layout = gitLayout(repo);
  scanGit(env, layout, findings);
  if (findings.length) return;

  const runAs =
    process.getuid() === 0 &&
    identity.uid > 0 &&
    readPath(repo).uid === identity.uid
      ? identity
      : undefined;
  const safe = runAs ? ["-c", "safe.directory=" + repo] : [];
  const git = command(
    "git",
    [
      ...safe,
      "rev-parse",
      "--path-format=absolute",
      "--absolute-git-dir",
      "--git-common-dir",
    ],
    { cwd: repo, env, encoding: "buffer" },
  );
  if (
    git.status !== 0 ||
    new TextDecoder("utf-8", { fatal: true }).decode(git.stdout) !==
      layout.gitDir + "\n" + layout.common + "\n"
  ) {
    findings.push({ kind: "git:UNINSPECTABLE", path: "[checkout]" });
    return;
  }

  const before = checkoutStamp(repo, layout.common);
  const code = accountGuard(manifest.launcher, repo, runAs, env);
  if (checkoutStamp(repo, layout.common) !== before)
    findings.push({ kind: "guard:CHECKOUT_CHANGED", path: "[checkout]" });
  if (code !== "ACCOUNT_UNBOUND")
    findings.push({ kind: "guard:" + code, path: "[checkout]" });
  if (findings.length === 0) scanGit(env, layout, findings);
}

function scanImage(manifest, homes, findings) {
  function state(actual, path) {
    if (readPath(actual)) findings.push({ kind: "sandbox:state", path });
  }
  function entries(root, label, allowed) {
    if (!readPath(root)) return;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isFile() || !allowed.has(entry.name))
        findings.push({
          kind: "sandbox:state",
          path: label + "/" + entry.name,
        });
    }
  }

  for (const [index, home] of homes.entries())
    entries(home, index === 0 ? "[home]" : "[manifest home]", shellFiles);

  for (const file of [".env", ".env.local", ".forge-sandbox"])
    state(manifest.repo.dir + "/" + file, "[checkout]/" + file);
  state("/etc/forge-sandbox/runtime", "[system sandbox]/runtime");
  state(manifest.account.approvalFile, "[approval file]");
  for (const [name, label] of [
    ["FORGE_DEVICE_ROOT", "[device root]"],
    ["FORGE_SANDBOX_APPROVAL_FILE", "[approval override]"],
  ]) {
    if (process.env[name]) state(resolve(process.env[name]), label);
  }
  for (const [name, label] of [
    ["GH_CONFIG_DIR", "[gh config]"],
    ["XDG_CONFIG_HOME", "[xdg config]"],
    ["XDG_DATA_HOME", "[xdg data]"],
  ]) {
    if (process.env[name])
      entries(resolve(process.env[name]), label, new Set());
  }
  for (const [name, value] of Object.entries(process.env)) {
    if (
      value &&
      (tokenNames.includes(name) ||
        name === "FORGE_DEVICE_ID" ||
        /^GIT_(CONFIG(_(COUNT|PARAMETERS|SYSTEM|GLOBAL|KEY_\d+|VALUE_\d+))?|AUTHOR_.*|COMMITTER_.*|ASKPASS|SSH(_COMMAND)?|PROXY_COMMAND)$/.test(
          name,
        ))
    )
      findings.push({ kind: "sandbox:environment", path: name });
  }
}

function seal(manifest) {
  if (process.platform !== "linux" || !absolutePath(process.env.HOME))
    return [30, { ok: false, code: "SANDBOX_PREREQUISITE_MISSING" }];
  const env = {
    PATH: systemPath,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
  };
  const passwd = command("getent", ["passwd", manifest.user], { env });
  const fields = passwd.stdout?.trimEnd().split(":") ?? [];
  if (
    passwd.status !== 0 ||
    fields.length !== 7 ||
    fields[0] !== manifest.user ||
    !absolutePath(fields[5]) ||
    !/^\d+$/.test(fields[2]) ||
    !/^\d+$/.test(fields[3])
  )
    return [30, { ok: false, code: "SANDBOX_USER_HOME_UNAVAILABLE" }];

  const homes = [...new Set([process.env.HOME, fields[5]])];
  const findings = [];
  scanImage(manifest, homes, findings);
  if (findings.length === 0) {
    try {
      inspectClone(
        manifest,
        { uid: Number(fields[2]), gid: Number(fields[3]) },
        env,
        findings,
      );
      if (findings.length === 0) scanImage(manifest, homes, findings);
    } catch (error) {
      if (error?.code === "ERR_ENCODING_INVALID_ENCODED_DATA")
        return [40, { ok: false, code: "SANDBOX_TEXT_INVALID" }];
      findings.push({ kind: "git:UNINSPECTABLE", path: "[checkout]" });
    }
  }
  return findings.length === 0
    ? [0, { ok: true, sealed: true }]
    : [20, { ok: false, code: "SANDBOX_STATE_PRESENT", findings }];
}

function main(args) {
  if (
    args[0] !== "seal" ||
    (args.length !== 1 &&
      !(args.length === 3 && args[1] === "--manifest" && args[2]))
  ) {
    return [40, { ok: false, code: "SANDBOX_USAGE_INVALID" }];
  }
  let manifest;
  try {
    manifest = loadManifest(args[2] ?? defaultManifest);
  } catch {
    return [40, { ok: false, code: "SANDBOX_MANIFEST_INVALID" }];
  }
  try {
    return seal(manifest);
  } catch {
    return [
      20,
      {
        ok: false,
        code: "SANDBOX_STATE_PRESENT",
        findings: [{ kind: "inspection:FAILED", path: "[sandbox]" }],
      },
    ];
  }
}

const [status, result] = main(process.argv.slice(2));
process.stdout.write(JSON.stringify(result) + "\n");
process.exitCode = status;
