import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { readPath } from "./io.mjs";

const tokenNames = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
];
const gitIdentity =
  /^GIT_(CONFIG(_(COUNT|PARAMETERS|SYSTEM|GLOBAL|KEY_\d+|VALUE_\d+))?|AUTHOR_.*|COMMITTER_.*|ASKPASS|SSH(_COMMAND)?|PROXY_COMMAND)$/;

export function scanEntries(root, label, allowed, findings) {
  if (!readPath(root)) return;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isFile() || !allowed.has(entry.name))
      findings.push({ kind: "sandbox:state", path: label + "/" + entry.name });
  }
}

export function scanState(manifest, env, findings) {
  function state(actual, path) {
    if (readPath(actual)) findings.push({ kind: "sandbox:state", path });
  }
  for (const file of [".env", ".env.local", ".forge-sandbox"])
    state(manifest.repo.dir + "/" + file, "[checkout]/" + file);
  state("/etc/forge-sandbox/runtime", "[system sandbox]/runtime");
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
  ]) {
    if (env[name]) scanEntries(resolve(env[name]), label, new Set(), findings);
  }
  for (const [name, value] of Object.entries(env)) {
    if (
      value &&
      (tokenNames.includes(name) ||
        name === "FORGE_DEVICE_ID" ||
        gitIdentity.test(name))
    )
      findings.push({ kind: "sandbox:environment", path: name });
  }
}
