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
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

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
const limit = 1024 * 1024;
const systemPath = "/usr/local/bin:/usr/bin:/bin";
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
    ...options,
    encoding: "utf8",
    maxBuffer: limit,
    timeout: 30_000,
    stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
}

function accountGuard(manifest, env) {
  const { repo, launcher } = manifest;
  const temp = mkdtempSync(join(tmpdir(), "forge-sandbox-seal-"));
  try {
    const result = command(
      join(launcher.bin, launcher.names[0]),
      ["accounts", "check", "--json"],
      {
        cwd: repo.dir,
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
    if (
      result.status > 0 &&
      message?.ok === false &&
      textMatches(code, /^[A-Z][A-Z0-9_]{0,63}$/)
    )
      return code;
    return "UNEXPECTED_RESULT";
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function inspectClone(manifest, homes, env, findings) {
  const repo = resolve(manifest.repo.dir);
  if (!readPath(repo)) return;
  const git = {
    cwd: repo,
    env: { ...env, GIT_CEILING_DIRECTORIES: dirname(repo) },
  };
  const layout = command(
    "git",
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    git,
  );
  const common = layout.stdout?.replace(/\n$/, "");
  if (layout.status !== 0 || !absolutePath(common)) {
    findings.push({ kind: "git:UNINSPECTABLE", path: "[checkout]" });
    return;
  }

  for (const file of accountPaths) {
    const path = join(common, file);
    if (readPath(path))
      findings.push({
        kind: "forge:account-file",
        path: "[git common dir]/" + file,
      });
  }

  const configPath = join(common, "config");
  const stat = readPath(configPath);
  if (!stat?.isFile()) {
    findings.push({ kind: "git:UNINSPECTABLE", path: gitConfigDiagnostic });
    return;
  }
  const config = readText(configPath);
  const include = command(
    "git",
    [
      "config",
      "--no-includes",
      "--null",
      "--file",
      "-",
      "--get-regexp",
      "^include(if\\..*)?\\.path$",
    ],
    { ...git, input: config },
  );
  if ((include.status !== 0 && include.status !== 1) || include.error) {
    findings.push({ kind: "git:UNINSPECTABLE", path: gitConfigDiagnostic });
    return;
  }
  const ownedPath = join(common, OWNED);
  const paths = include.stdout
    .split("\0")
    .filter(Boolean)
    .map((entry) => entry.slice(entry.indexOf("\n") + 1));
  const ownsInclude = paths.some((path) =>
    path.startsWith("~/")
      ? homes.some((home) => resolve(home, path.slice(2)) === ownedPath)
      : resolve(common, path) === ownedPath,
  );
  if (config.includes(MARK) || ownsInclude) {
    findings.push({ kind: "forge:account-include", path: gitConfigDiagnostic });
  }

  const code = accountGuard(manifest, env);
  if (code !== "ACCOUNT_UNBOUND")
    findings.push({ kind: "guard:" + code, path: "[checkout]" });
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
    !absolutePath(fields[5])
  )
    return [30, { ok: false, code: "SANDBOX_USER_HOME_UNAVAILABLE" }];

  const homes = [...new Set([process.env.HOME, fields[5]])];
  const findings = [];
  scanImage(manifest, homes, findings);
  if (findings.length === 0) {
    try {
      inspectClone(manifest, homes, env, findings);
    } catch {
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
