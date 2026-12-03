#!/usr/bin/env node
import {
  lchownSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { relative } from "node:path";
import { checkoutStamp, inspectGit, scanGit } from "./git.mjs";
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
const refuse = (status, code, detail) => [
  status,
  { ok: false, code, ...detail },
];
const blocked = (findings) => refuse(20, "SANDBOX_STATE_PRESENT", { findings });
const bootToken =
  /(?:^|[;\t ])(?:export[ \t]+)?(?:GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN|FORGE_DEVICE_ID)[ \t]*=/m;

function scanBootEnvironment(findings) {
  const label = "[persistent environment]";
  const files = ["/etc/environment", "/etc/profile"];
  for (const root of ["/etc", "/run", "/usr/local/lib", "/usr/lib"]) {
    const dir = root + "/environment.d";
    const entry = readPath(dir);
    if (!entry) continue;
    if (!trustedDirectPath(dir, entry, 0))
      throw new Error("Untrusted boot environment");
    for (const name of readdirSync(dir))
      if (name.endsWith(".conf")) files.push(dir + "/" + name);
  }
  for (const file of files) {
    const entry = readPath(file);
    if (!entry) continue;
    const target = entry.isSymbolicLink() && realpathSync.native(file);
    if (
      file !== "/etc/environment" &&
      (target === "/etc/environment" || target === "/dev/null")
    )
      continue;
    if (!trustedDirectPath(file, entry, 0))
      throw new Error("Untrusted boot environment");
    if (bootToken.test(readText(file)))
      recordFinding(findings, "sandbox:environment", label);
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
  const temp = mkdtempSync(root + "/forge-sandbox-seal-");
  try {
    if (identity) lchownSync(temp, identity.uid, identity.gid);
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
    rmSync(temp, { recursive: true, force: true });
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
    scanBootEnvironment(findings);
  };
  preflight();
  if (findings.length) return blocked(findings);
  try {
    const checkout = inspectGit(manifest.repo.dir, user, findings);
    if (checkout) {
      const { repo, layout, runAs } = checkout;
      const before = checkoutStamp(repo, layout.common);
      const code = accountGuard(manifest.launcher, repo, runAs, findings);
      if (checkoutStamp(repo, layout.common) !== before)
        recordFinding(findings, "guard:CHECKOUT_CHANGED", "[checkout]");
      if (code && code !== "ACCOUNT_UNBOUND")
        recordFinding(findings, "guard:" + code, "[checkout]");
      if (!findings.length) scanGit(layout, findings);
    }
    if (!findings.length) preflight();
  } catch (error) {
    if (error?.code === "ERR_ENCODING_INVALID_ENCODED_DATA")
      return refuse(40, "SANDBOX_TEXT_INVALID");
    recordFinding(findings, "git:UNINSPECTABLE", "[checkout]");
  }
  return findings.length ? blocked(findings) : [0, { ok: true, sealed: true }];
}

function main([action, flag, path, ...extra]) {
  if (
    action !== "seal" ||
    extra.length ||
    (flag !== undefined && (flag !== "--manifest" || !path))
  )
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
