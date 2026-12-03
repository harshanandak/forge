#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";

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
const gitConfigDiagnostic = "[git common dir]/config";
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
const limit = 1024 * 1024;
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
    return bytes.toString("utf8", 0, length);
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
    ...options,
    encoding: "utf8",
    maxBuffer: limit,
    timeout: 30_000,
    stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
}

function accountGuard(launcher, repo, env) {
  const temp = mkdtempSync(join(tmpdir(), "forge-sandbox-seal-"));
  try {
    const result = command(
      join(launcher.bin, launcher.names[0]),
      ["accounts", "check", "--json"],
      {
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

function metadataPath(base, value) {
  const path = value.replace(/\r?\n$/, "");
  const absolute = isAbsolute(path) ? path : base + "/" + path;
  if (!path || !absolutePath(absolute)) throw new Error("Invalid Git path");
  return realpathSync.native(absolute);
}

function cloneLayout(repo) {
  const dotGit = join(repo, ".git");
  const marker = readPath(dotGit);
  if (marker?.isDirectory() && !readPath(join(dotGit, "commondir")))
    return { gitDir: dotGit, common: dotGit };
  if (!marker?.isFile()) throw new Error("Invalid Git pointer");
  const pointer = readText(dotGit);
  if (!pointer.startsWith("gitdir: ")) throw new Error("Invalid Git pointer");
  const gitDir = metadataPath(repo, pointer.slice("gitdir: ".length));
  const worktrees = dirname(gitDir);
  const common = dirname(worktrees);
  if (
    basename(worktrees) !== "worktrees" ||
    basename(common) !== ".git" ||
    readPath(join(common, "commondir")) ||
    metadataPath(gitDir, readText(join(gitDir, "commondir"))) !== common ||
    metadataPath(gitDir, readText(join(gitDir, "gitdir"))) !== dotGit
  )
    throw new Error("Inconsistent Git worktree metadata");
  return { gitDir, common };
}

function credentialUrl(value) {
  if (!URL.canParse(value)) return /^https?:/i.test(value);
  const url = new URL(value);
  const web = url.protocol === "https:" || url.protocol === "http:";
  return Boolean(url.password || (web && (url.username || url.search)));
}

function inspectConfig(common, homes, env, findings) {
  const config = readText(join(common, "config"));
  const settings = command(
    "git",
    [
      "config",
      "--no-includes",
      "--null",
      "--file",
      "-",
      "--get-regexp",
      "^(include(if\\..*)?\\.path|remote\\..*\\.(url|pushurl)|url\\..*\\.(insteadof|pushinsteadof)|http(\\..*)?\\.extraheader|core\\.worktree)$",
    ],
    { cwd: "/", env, input: config },
  );
  if ((settings.status !== 0 && settings.status !== 1) || settings.error) {
    findings.push({ kind: "git:UNINSPECTABLE", path: gitConfigDiagnostic });
    return false;
  }

  const ownedPath = join(common, OWNED);
  const configFindings = new Set();
  if (config.includes(MARK)) configFindings.add("forge:account-include");
  for (const entry of settings.stdout.split("\0").filter(Boolean)) {
    const at = entry.indexOf("\n");
    const key = at < 0 ? entry : entry.slice(0, at);
    const value = at < 0 ? "" : entry.slice(at + 1);
    if (/^include(if\..*)?\.path$/.test(key)) {
      const path = value
        .split("/")
        .filter((part) => part !== ".")
        .join("/");
      const owned =
        path === OWNED ||
        path === ownedPath ||
        (path.startsWith("~/") &&
          homes.some((home) => home + path.slice(1) === ownedPath));
      configFindings.add(owned ? "forge:account-include" : "git:UNINSPECTABLE");
    } else if (
      (key.startsWith("remote.") && credentialUrl(value)) ||
      (key.startsWith("url.") &&
        credentialUrl(key.slice(4, key.lastIndexOf("."))))
    ) {
      configFindings.add("credential:git-url");
    } else if (
      key.startsWith("http.") &&
      /^\s*(?:proxy-)?authorization\s*:/i.test(value)
    ) {
      configFindings.add("credential:git-header");
    } else if (key === "core.worktree") {
      configFindings.add("git:UNINSPECTABLE");
    }
  }
  for (const kind of configFindings)
    findings.push({ kind, path: gitConfigDiagnostic });
  return !configFindings.has("git:UNINSPECTABLE");
}

function inspectClone(manifest, homes, env, findings) {
  if (!readPath(manifest.repo.dir)) return;
  const repo = realpathSync.native(manifest.repo.dir);
  const { gitDir, common } = cloneLayout(repo);

  const forgeDir = readPath(join(common, "forge"));
  let unsafe = forgeDir !== undefined && !forgeDir.isDirectory();
  for (const file of accountPaths) {
    const stat = readPath(join(common, file));
    if (!stat) continue;
    findings.push({
      kind: "forge:account-file",
      path: "[git common dir]/" + file,
    });
    if (
      file !== "forge/accounts.apply.lock" &&
      (!stat.isFile() || stat.nlink !== 1)
    )
      unsafe = true;
  }
  const worktreeConfig = readPath(join(gitDir, "config.worktree"));
  if (worktreeConfig)
    findings.push({
      kind: "git:UNINSPECTABLE",
      path: "[git dir]/config.worktree",
    });
  if (unsafe)
    findings.push({
      kind: "git:UNINSPECTABLE",
      path: "[git common dir]/forge",
    });
  if (!inspectConfig(common, homes, env, findings) || unsafe || worktreeConfig)
    return;

  const layout = command(
    "git",
    [
      "rev-parse",
      "--path-format=absolute",
      "--absolute-git-dir",
      "--git-common-dir",
    ],
    { cwd: repo, env: { ...env, GIT_CEILING_DIRECTORIES: dirname(repo) } },
  );
  if (layout.status !== 0 || layout.stdout !== gitDir + "\n" + common + "\n") {
    findings.push({ kind: "git:UNINSPECTABLE", path: "[checkout]" });
    return;
  }

  const code = accountGuard(manifest.launcher, repo, env);
  if (code !== "ACCOUNT_UNBOUND")
    findings.push({ kind: "guard:" + code, path: "[checkout]" });
}

function seal(manifest) {
  if (process.platform !== "linux" || !absolutePath(process.env.HOME)) {
    return [30, { ok: false, code: "SANDBOX_PREREQUISITE_MISSING" }];
  }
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
    !absolutePath(fields[5])
  ) {
    return [30, { ok: false, code: "SANDBOX_USER_HOME_UNAVAILABLE" }];
  }
  const homes = [...new Set([process.env.HOME, fields[5]])];
  const findings = [];
  const inspected = new Set();
  function checkPath(kind, actual, path) {
    if (inspected.has(actual)) return;
    inspected.add(actual);
    if (readPath(actual)) findings.push({ kind, path });
  }
  function checkConfig(root, label) {
    checkPath(
      "credential:file",
      root + "/gh/hosts.yml",
      label + "/gh/hosts.yml",
    );
    checkPath(
      "credential:file",
      root + "/git/credentials",
      label + "/git/credentials",
    );
  }
  function checkRuntime(root, label) {
    checkPath(
      "forge:runtime-state",
      root + "/.forge-sandbox",
      label + "/.forge-sandbox",
    );
    for (const file of [".env", ".env.local"])
      checkPath("forge:device-env", root + "/" + file, label + "/" + file);
  }
  for (const [index, home] of homes.entries()) {
    const label = index === 0 ? "[home]" : "[manifest home]";
    checkPath("forge:device-root", home + "/.forge", label + "/.forge");
    checkPath(
      "credential:file",
      home + "/.git-credentials",
      label + "/.git-credentials",
    );
    checkConfig(home + "/.config", label + "/.config");
    checkRuntime(home, label);
  }
  checkRuntime(manifest.repo.dir, "[checkout]");
  checkPath(
    "forge:runtime-state",
    "/etc/forge-sandbox/runtime",
    "[system sandbox]/runtime",
  );
  checkPath("forge:approval", manifest.account.approvalFile, "[approval file]");
  if (process.env.FORGE_SANDBOX_APPROVAL_FILE)
    checkPath(
      "forge:approval",
      process.env.FORGE_SANDBOX_APPROVAL_FILE,
      "[approval override]",
    );
  if (Object.hasOwn(process.env, "FORGE_DEVICE_ID"))
    findings.push({ kind: "forge:device-id", path: "FORGE_DEVICE_ID" });
  if (Object.hasOwn(process.env, "FORGE_DEVICE_ROOT"))
    checkPath(
      "forge:device-root",
      process.env.FORGE_DEVICE_ROOT || ".",
      "[device root]",
    );
  if (process.env.XDG_CONFIG_HOME)
    checkConfig(process.env.XDG_CONFIG_HOME, "[xdg config]");
  if (process.env.GH_CONFIG_DIR)
    checkPath(
      "credential:file",
      process.env.GH_CONFIG_DIR + "/hosts.yml",
      "[gh config]/hosts.yml",
    );
  for (const name of tokenNames) {
    if (Object.hasOwn(process.env, name))
      findings.push({ kind: "credential:env", path: name });
  }
  try {
    inspectClone(manifest, homes, env, findings);
  } catch {
    findings.push({ kind: "git:UNINSPECTABLE", path: "[checkout]" });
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
