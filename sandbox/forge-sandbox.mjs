#!/usr/bin/env node
import fs from "node:fs";
import { relative } from "node:path";
import {
  checkoutStamp,
  inspectGit,
  scanGit,
  scanSystemGit,
  verifyCheckout,
} from "./git.mjs";
import { sandboxUser, scanHomes } from "./homes.mjs";
import { command, systemEnvironment } from "./command.mjs";
import { recordFinding } from "./findings.mjs";
import { readPath, readText, trustedDirectPath } from "./io.mjs";
import { absolutePath, loadManifest } from "./manifest.mjs";
import { scanState } from "./preflight.mjs";

const guardCodes = new Set(
  `ACCOUNT_UNBOUND ACCOUNT_INTEGRITY ACCOUNT_HOST_UNSUPPORTED ACCOUNT_UNAVAILABLE
UNAVAILABLE UNKNOWN_COMMAND INPUT_INVALID CONTEXT_MISSING`.split(/\s+/),
);
const isolated =
  "HOME FORGE_DEVICE_ROOT XDG_CONFIG_HOME XDG_STATE_HOME XDG_CACHE_HOME TMPDIR";
const refuse = (status, code) => [status, { ok: false, code }];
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

function accountGuard(launcher, repo, identity, findings) {
  const executable = launcher.bin + "/" + launcher.names[0];
  const entry = readPath(executable);
  if (
    !entry?.isFile() ||
    !trustedDirectPath(executable, entry, identity?.uid ?? process.getuid())
  )
    return recordFinding(findings, "guard:UNTRUSTED_LAUNCHER", "[launcher]");
  const root = process.getuid() === 0 ? "/run" : process.env.HOME;
  const dir = readPath(root);
  if (
    !dir?.isDirectory() ||
    !trustedDirectPath(root, dir, process.getuid()) ||
    !/^\.\.(?:\/|$)/.test(relative(repo, root))
  )
    return recordFinding(findings, "guard:UNTRUSTED_SCRATCH", "[launcher]");
  const temp = fs.mkdtempSync(root + "/forge-sandbox-seal-");
  try {
    if (identity) fs.lchownSync(temp, identity.uid, identity.gid);
    const result = command(executable, ["accounts", "check", "--json"], {
      ...identity,
      cwd: repo,
      env: {
        ...systemEnvironment,
        ...Object.fromEntries(isolated.split(" ").map((name) => [name, temp])),
      },
    });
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
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function seal(manifest) {
  const home = process.env.HOME;
  if (process.platform !== "linux" || !absolutePath(home))
    return refuse(30, "SANDBOX_PREREQUISITE_MISSING");
  const user = sandboxUser(manifest.user);
  if (!user) return refuse(30, "SANDBOX_USER_HOME_UNAVAILABLE");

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
      const { repo, layout, runAs } = checkout;
      const before = checkoutStamp(repo, layout.common);
      verifyCheckout(checkout, manifest.repo.commit, findings);
      if (findings.length) return blocked(findings);
      const code = accountGuard(manifest.launcher, repo, runAs, findings);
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
