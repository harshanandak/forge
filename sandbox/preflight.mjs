import { readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { recordFinding } from "./findings.mjs";
import { readPath } from "./io.mjs";

const tokenNames = new Set([
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "FORGE_DEVICE_ID",
]);
const gitIdentity =
  /^GIT_(CONFIG(_(COUNT|PARAMETERS|SYSTEM|GLOBAL|KEY_\d+|VALUE_\d+))?|AUTHOR_.*|COMMITTER_.*|ASKPASS|SSH(_COMMAND)?|PROXY_COMMAND)$/;

function inspectState(findings, label, inspect) {
  try {
    inspect();
  } catch {
    recordFinding(findings, "sandbox:state-uninspectable", label);
  }
}

export function scanEntries(root, label, findings, accept = () => false) {
  inspectState(findings, label, () => {
    if (!readPath(root)) return;
    const rejected = readdirSync(root, { withFileTypes: true }).filter(
      (entry) => !accept(entry),
    );
    recordFinding(findings, "sandbox:state", label, rejected.length);
  });
}

export function scanState(manifest, env, findings, systemRuntime) {
  function state(actual, label) {
    inspectState(findings, label, () => {
      if (readPath(actual)) recordFinding(findings, "sandbox:state", label);
    });
  }
  inspectState(findings, "[checkout]", () => {
    const checkout = statSync(manifest.repo.dir, { throwIfNoEntry: false });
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
  ]) {
    if (env[name]) state(resolve(env[name]), label);
  }
  for (const [name, label] of [
    ["GH_CONFIG_DIR", "[gh config]"],
    ["XDG_CONFIG_HOME", "[xdg config]"],
    ["XDG_DATA_HOME", "[xdg data]"],
    ["XDG_STATE_HOME", "[xdg state]"],
    ["XDG_CACHE_HOME", "[xdg cache]"],
  ]) {
    if (env[name]) scanEntries(resolve(env[name]), label, findings);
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
