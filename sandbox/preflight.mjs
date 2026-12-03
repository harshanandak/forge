import { readdirSync, realpathSync } from "node:fs";
import { recordFinding } from "./findings.mjs";
import { readPath, trustedPath } from "./io.mjs";
import { absolutePath } from "./manifest.mjs";

const tokenNames = new Set([
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "FORGE_DEVICE_ID",
]);
const gitIdentity =
  /^GIT_(CONFIG(_(COUNT|PARAMETERS|SYSTEM|GLOBAL|KEY_\d+|VALUE_\d+))?|AUTHOR_.*|COMMITTER_.*|ASKPASS|SSH(_COMMAND)?|PROXY_COMMAND)$/;

export function scanEntries(root, label, findings, accept = () => false) {
  const rejected = readdirSync(root, { withFileTypes: true }).filter(
    (entry) => !accept(entry),
  );
  recordFinding(findings, "sandbox:state", label, rejected.length);
}

export function scanState(manifest, env, findings, systemRuntime) {
  function scanPath(label, inspect) {
    try {
      inspect();
    } catch {
      recordFinding(findings, "sandbox:state-uninspectable", label);
    }
  }
  function state(actual, label) {
    scanPath(label, () => {
      if (readPath(actual)) recordFinding(findings, "sandbox:state", label);
    });
  }
  function scanOverride(name, label, inspect) {
    const path = env[name];
    if (!path) return;
    if (!absolutePath(path) || path.split("/").includes("..")) {
      recordFinding(findings, "sandbox:override-invalid", label);
      return;
    }
    scanPath(label, () => {
      const entry = readPath(path);
      if (
        (entry && realpathSync.native(path) !== path) ||
        !trustedPath(path, entry)
      )
        recordFinding(findings, "sandbox:override-invalid", label);
      else if (entry) inspect(path);
    });
  }
  scanPath("[checkout]", () => {
    const checkout = readPath(manifest.repo.dir.replace(/\/+$/, "") || "/");
    if (checkout?.isDirectory()) {
      for (const file of [".env", ".env.local", ".forge-sandbox"])
        state(manifest.repo.dir + "/" + file, "[checkout]/" + file);
    } else if (checkout || manifest.repo.cloneAt === "image") {
      recordFinding(findings, "sandbox:checkout", "[checkout]");
    }
  });
  state(systemRuntime, "[system sandbox]/runtime");
  state(manifest.account.approvalFile, "[approval file]");
  for (const [name, label] of [
    ["FORGE_DEVICE_ROOT", "[device root]"],
    ["FORGE_SANDBOX_APPROVAL_FILE", "[approval override]"],
  ])
    scanOverride(name, label, () =>
      recordFinding(findings, "sandbox:state", label),
    );
  for (const [name, label] of [
    ["GH_CONFIG_DIR", "[gh config]"],
    ["XDG_CONFIG_HOME", "[xdg config]"],
    ["XDG_DATA_HOME", "[xdg data]"],
    ["XDG_STATE_HOME", "[xdg state]"],
    ["XDG_CACHE_HOME", "[xdg cache]"],
  ])
    scanOverride(name, label, (root) => scanEntries(root, label, findings));
  const variables = Object.entries(env).filter(
    ([name, value]) =>
      value && (tokenNames.has(name) || gitIdentity.test(name)),
  );
  recordFinding(
    findings,
    "sandbox:environment",
    "[environment]",
    variables.length,
  );
}
