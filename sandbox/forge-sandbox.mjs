#!/usr/bin/env node
import { chownSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkoutStamp, inspectGit, scanGit } from "./git.mjs";
import { sandboxUser, scanHomes } from "./homes.mjs";
import { command, systemEnvironment } from "./command.mjs";
import { recordFinding } from "./findings.mjs";
import { absolutePath, loadManifest } from "./manifest.mjs";
import { scanState } from "./preflight.mjs";

const defaultManifest = "/etc/forge-sandbox/manifest.json";
const systemRuntime = "/etc/forge-sandbox/runtime";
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

function accountGuard(launcher, repo, identity) {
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
          ...systemEnvironment,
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

function seal(manifest) {
  const home = process.env.HOME;
  if (process.platform !== "linux" || !absolutePath(home))
    return [30, { ok: false, code: "SANDBOX_PREREQUISITE_MISSING" }];
  const user = sandboxUser(manifest.user);
  if (!user) return [30, { ok: false, code: "SANDBOX_USER_HOME_UNAVAILABLE" }];

  const findings = [];
  const preflight = () => {
    scanHomes(home, user.home, findings, manifest.skeletonDir);
    scanState(manifest, process.env, findings, systemRuntime);
  };
  preflight();
  if (findings.length === 0) {
    try {
      const checkout = inspectGit(manifest.repo.dir, user, findings);
      if (checkout) {
        const { repo, layout, runAs } = checkout;
        const before = checkoutStamp(repo, layout.common);
        const code = accountGuard(manifest.launcher, repo, runAs);
        if (checkoutStamp(repo, layout.common) !== before)
          recordFinding(findings, "guard:CHECKOUT_CHANGED", "[checkout]");
        if (code !== "ACCOUNT_UNBOUND")
          recordFinding(findings, "guard:" + code, "[checkout]");
        if (findings.length === 0) scanGit(layout, findings);
      }
      if (findings.length === 0) preflight();
    } catch (error) {
      if (error?.code === "ERR_ENCODING_INVALID_ENCODED_DATA")
        return [40, { ok: false, code: "SANDBOX_TEXT_INVALID" }];
      recordFinding(findings, "git:UNINSPECTABLE", "[checkout]");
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
        findings: [{ kind: "inspection:FAILED", path: "[sandbox]", count: 1 }],
      },
    ];
  }
}

const [status, result] = main(process.argv.slice(2));
process.stdout.write(JSON.stringify(result) + "\n");
process.exitCode = status;
