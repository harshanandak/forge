import { readdirSync, realpathSync, statSync } from "node:fs";
import { recordFinding } from "./findings.mjs";
import { readPath } from "./io.mjs";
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
  let inspecting = "[checkout]";
  function state(actual, label) {
    inspecting = label;
    if (readPath(actual)) recordFinding(findings, "sandbox:state", label);
  }
  function overridePath(name, label) {
    const path = env[name];
    if (!path) return undefined;
    if (!absolutePath(path) || path.split("/").includes("..")) {
      recordFinding(findings, "sandbox:override-invalid", label);
      return undefined;
    }
    inspecting = label;
    return readPath(path) ? realpathSync.native(path) : undefined;
  }
  try {
    const checkout = readPath(manifest.repo.dir, statSync);
    if (checkout?.isDirectory()) {
      for (const file of [".env", ".env.local", ".forge-sandbox"])
        state(manifest.repo.dir + "/" + file, "[checkout]/" + file);
    } else if (checkout || manifest.repo.cloneAt === "image") {
      recordFinding(findings, "sandbox:checkout", "[checkout]");
    }
    state(systemRuntime, "[system sandbox]/runtime");
    state(manifest.account.approvalFile, "[approval file]");
    for (const [name, label] of [
      ["FORGE_DEVICE_ROOT", "[device root]"],
      ["FORGE_SANDBOX_APPROVAL_FILE", "[approval override]"],
    ]) {
      if (overridePath(name, label))
        recordFinding(findings, "sandbox:state", label);
    }
    for (const [name, label] of [
      ["GH_CONFIG_DIR", "[gh config]"],
      ["XDG_CONFIG_HOME", "[xdg config]"],
      ["XDG_DATA_HOME", "[xdg data]"],
      ["XDG_STATE_HOME", "[xdg state]"],
      ["XDG_CACHE_HOME", "[xdg cache]"],
    ]) {
      const root = overridePath(name, label);
      if (root) scanEntries(root, label, findings);
    }
  } catch {
    recordFinding(findings, "sandbox:state-uninspectable", inspecting);
  }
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
