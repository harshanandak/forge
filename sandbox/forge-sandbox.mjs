#!/usr/bin/env node
import fs from "node:fs";
import { basename, join, relative } from "node:path";
import {
  checkoutStamp,
  gitLayout,
  inspectGit,
  scanGit,
  scanSystemGit,
  verifyCheckout,
} from "./git.mjs";
import { sandboxUser, scanHomes, scratchPattern } from "./homes.mjs";
import { command, systemEnvironment } from "./command.mjs";
import { recordFinding } from "./findings.mjs";
import {
  readPath,
  readText,
  requireTrustedStore,
  trustedDirectPath,
  withPinnedDirectory,
} from "./io.mjs";
import { absolutePath, loadManifest } from "./manifest.mjs";
import { scanState } from "./preflight.mjs";

const guardCodes = new Set(
  `ACCOUNT_UNBOUND ACCOUNT_INTEGRITY ACCOUNT_HOST_UNSUPPORTED ACCOUNT_UNAVAILABLE
UNAVAILABLE UNKNOWN_COMMAND INPUT_INVALID CONTEXT_MISSING`.split(/\s+/),
);
const isolated =
  "HOME FORGE_DEVICE_ROOT XDG_CONFIG_HOME XDG_STATE_HOME XDG_CACHE_HOME TMPDIR";
const refuse = (status, code, message) => [
  status,
  { ok: false, code, message },
];
const blocked = (findings) => [
  20,
  { ok: false, code: "SANDBOX_STATE_PRESENT", findings },
];
const bootToken =
  /(?:^|[;\t ])(?:export[ \t]+)?(?:GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN|FORGE_DEVICE_ID)[ \t]*=/m;
const bootLabel = "[persistent environment]";

function scanBootEnvironment(findings) {
  const files = ["/etc/environment", "/etc/profile", "/etc/bash.bashrc"];
  const dirs = ["/etc", "/run", "/usr/local/lib", "/usr/lib"].map(
    (root) => root + "/environment.d",
  );
  for (const dir of ["/etc/profile.d", ...dirs]) {
    const entry = readPath(dir);
    if (!entry) continue;
    if (!trustedDirectPath(dir, entry, 0))
      throw new Error("Untrusted boot environment");
    for (const name of fs.readdirSync(dir))
      if (name.endsWith(dir === "/etc/profile.d" ? ".sh" : ".conf"))
        files.push(dir + "/" + name);
  }
  for (let file of files) {
    let entry = readPath(file);
    if (!entry) continue;
    const target = entry.isSymbolicLink() && fs.realpathSync.native(file);
    if (
      file.endsWith(".conf") &&
      ["/etc/environment", "/dev/null"].includes(target)
    )
      continue;
    if (file.startsWith("/etc/profile.d/") && target && entry.uid === 0) {
      file = fs.readlinkSync(file);
      entry = absolutePath(file) && readPath(file);
    }
    if (!entry?.isFile() || !trustedDirectPath(file, entry, 0))
      throw new Error("Untrusted boot environment");
    if (bootToken.test(readText(file)))
      recordFinding(findings, "sandbox:environment", bootLabel);
  }
}

const linuxOpenPath = 0o10000000;
const outside = (directory, path) =>
  /^\.\.(?:\/|$)/.test(relative(directory, path));

function pinLauncher(launcher, checkoutRoots) {
  const executable = launcher.bin + "/" + launcher.names[0];
  if (!checkoutRoots.every((root) => outside(root, executable)))
    throw new Error("Launcher is inside the checkout");
  const fd = fs.openSync(executable, linuxOpenPath | fs.constants.O_NOFOLLOW);
  try {
    const entry = fs.fstatSync(fd);
    if (
      !entry.isFile() ||
      !trustedDirectPath(executable, entry, process.getuid()) ||
      fs.realpathSync.native("/proc/self/fd/" + fd) !== executable
    )
      throw new Error("Untrusted launcher");
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

const receipt = (path, entry, roots) =>
  JSON.stringify([path, entry.dev, entry.ino, ...roots]);

function reclaimScratch(pinned, root, repo) {
  for (const name of fs.readdirSync(pinned)) {
    const match = scratchPattern.exec(name);
    if (!match) continue;
    try {
      process.kill(Number(match[1]), 0);
      continue;
    } catch (error) {
      if (error.code !== "ESRCH") continue;
    }
    try {
      const path = join(root, name);
      const directory = join(pinned, name);
      const checkout = requireTrustedStore(repo, readPath(repo)?.uid);
      const layout = gitLayout(repo, checkout.uid);
      if (!layout) continue;
      const roots = [repo, layout.common];
      if (!roots.every((item) => outside(path, item) && outside(item, path)))
        continue;
      withPinnedDirectory(path, (scratch) => {
        const marker = readText(
          join(scratch, ".seal-owner"),
          (stat) =>
            stat.uid === process.getuid() && (stat.mode & 0o777) === 0o600,
        );
        const entry = fs.statSync(scratch);
        const current = fs.lstatSync(directory);
        if (
          current.isDirectory() &&
          marker === receipt(path, entry, roots) &&
          marker === receipt(path, current, roots)
        )
          fs.rmSync(directory, { recursive: true, force: true });
      });
    } catch {
      continue;
    }
  }
}

function withScratch(checkoutRoots, run) {
  const owner = process.getuid();
  const root = owner === 0 ? "/run" : process.env.HOME;
  if (!checkoutRoots.every((directory) => outside(directory, root)))
    throw new Error("Scratch is inside the checkout");
  const expected = requireTrustedStore(root, owner);
  if (expected.uid !== owner) throw new Error("Scratch is not operator-owned");
  return withPinnedDirectory(
    root,
    (pinned) => {
      if (!run) return reclaimScratch(pinned, root, checkoutRoots[0]);
      const directory = fs.mkdtempSync(
        join(pinned, `forge-sandbox-seal-${process.pid}-`),
      );
      const created = fs.lstatSync(directory);
      if (!created.isDirectory()) throw new Error("Scratch directory changed");
      let result;
      let replaced;
      try {
        const path = join(root, basename(directory));
        if (fs.realpathSync.native(directory) !== path)
          throw new Error("Scratch path changed");
        fs.writeFileSync(
          join(directory, ".seal-owner"),
          receipt(path, created, checkoutRoots),
          { flag: "wx", mode: 0o600 },
        );
        result = run(directory, path);
      } finally {
        const entry = readPath(directory);
        replaced =
          !entry?.isDirectory() ||
          entry.dev !== created.dev ||
          entry.ino !== created.ino;
        if (!replaced) fs.rmSync(directory, { recursive: true, force: true });
      }
      if (replaced) throw new Error("Scratch directory changed");
      return result;
    },
    (entry) => {
      requireTrustedStore(root, owner, entry);
      return (
        entry.uid === owner &&
        entry.dev === expected.dev &&
        entry.ino === expected.ino
      );
    },
  );
}

function accountGuard(launcher, { repo, layout, runAs }, findings) {
  const roots = [repo, layout.common];
  let fd;
  try {
    fd = pinLauncher(launcher, roots);
  } catch {
    return recordFinding(findings, "guard:UNTRUSTED_LAUNCHER", "[launcher]");
  }
  let result;
  try {
    result = withScratch(roots, (directory, path) => {
      if (runAs) fs.lchownSync(directory, runAs.uid, runAs.gid);
      return command(
        "/proc/self/fd/3",
        ["accounts", "check", "--json"],
        {
          ...runAs,
          cwd: repo,
          env: {
            ...systemEnvironment,
            ...Object.fromEntries(
              isolated.split(" ").map((name) => [name, path]),
            ),
          },
        },
        [fd],
      );
    });
  } catch {
    return recordFinding(findings, "guard:UNTRUSTED_SCRATCH", "[launcher]");
  } finally {
    fs.closeSync(fd);
  }
  if (result.error || result.signal) return "UNAVAILABLE";
  try {
    const message = JSON.parse(result.stdout);
    const code = message?.error?.code;
    return result.status > 0 && message?.ok === false && guardCodes.has(code)
      ? code
      : "UNEXPECTED_RESULT";
  } catch {
    return "INVALID_RESPONSE";
  }
}

function tryReclaimScratch(repo) {
  try {
    withScratch([repo]);
    return true;
  } catch {
    return false;
  }
}

function seal(manifest) {
  const home = process.env.HOME;
  if (process.platform !== "linux" || !absolutePath(home))
    return refuse(30, "SANDBOX_PREREQUISITE_MISSING");
  const user = sandboxUser(manifest.user);
  if (!user) return refuse(30, "SANDBOX_USER_HOME_UNAVAILABLE");

  const version = command("git", ["--version"], { cwd: "/" });
  const [, major, minor] =
    /^git version (\d+)\.(\d+)\b/.exec(version.stdout) ?? [];
  if (version.status !== 0 || !(+major > 2 || (+major === 2 && +minor >= 42)))
    return refuse(
      30,
      "SANDBOX_PREREQUISITE_MISSING",
      "Git 2.42 or newer is required",
    );
  tryReclaimScratch(manifest.repo.dir);

  const findings = [];
  const preflight = () => {
    scanHomes(home, user.home, findings, manifest.skeletonDir);
    scanState(manifest, process.env, findings, "/etc/forge-sandbox/runtime");
    try {
      scanBootEnvironment(findings);
    } catch {
      recordFinding(findings, "sandbox:environment-uninspectable", bootLabel);
    }
    try {
      scanSystemGit(findings);
    } catch {
      recordFinding(findings, "git:UNINSPECTABLE", "[system git]");
    }
  };
  preflight();
  if (findings.length) return blocked(findings);
  try {
    const checkout = inspectGit(manifest.repo.dir, user, findings);
    if (checkout) {
      const { repo, layout } = checkout;
      const before = checkoutStamp(repo, layout.common);
      verifyCheckout(checkout, manifest.repo.commit, findings);
      if (findings.length) return blocked(findings);
      const code = accountGuard(manifest.launcher, checkout, findings);
      if (checkoutStamp(repo, layout.common) !== before)
        recordFinding(findings, "guard:CHECKOUT_CHANGED", "[checkout]");
      if (code && code !== "ACCOUNT_UNBOUND")
        recordFinding(findings, "guard:" + code, "[checkout]");
      if (!findings.length) scanGit(layout, findings);
    }
    if (!findings.length) preflight();
  } catch (error) {
    const kind =
      error?.code === "ERR_ENCODING_INVALID_ENCODED_DATA"
        ? "git:TEXT_INVALID"
        : "git:UNINSPECTABLE";
    recordFinding(findings, kind, "[checkout]");
  }
  return findings.length ? blocked(findings) : [0, { ok: true, sealed: true }];
}

function main([action, flag, path, ...extra]) {
  const validFlag = flag === undefined || (flag === "--manifest" && path);
  if (action !== "seal" || extra.length || !validFlag)
    return refuse(40, "SANDBOX_USAGE_INVALID");
  let manifest;
  try {
    manifest = loadManifest(path ?? "/etc/forge-sandbox/manifest.json");
    return seal(manifest);
  } catch {
    if (!manifest) return refuse(40, "SANDBOX_MANIFEST_INVALID");
    return blocked([
      { kind: "inspection:FAILED", path: "[sandbox]", count: 1 },
    ]);
  }
}

const [status, result] = main(process.argv.slice(2));
process.stdout.write(JSON.stringify(result) + "\n");
process.exitCode = status;
