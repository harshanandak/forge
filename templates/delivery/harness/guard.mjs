// Command-text guard derived from agent-config's guard-bash.js. Never execute input.
import { readFileSync } from "node:fs";
import { commandRule } from "./guard-rules.mjs";

const reasons = {
  "env-dump": "Request one ordinary variable explicitly.",
  "secret-variable":
    "Test whether the secret is present instead of printing it.",
  "secret-file": "Inspect a redacted example instead of credential contents.",
  "provider-env":
    "Use presence checks instead of listing provider secret values.",
  "rm-root":
    "Choose a specific project directory instead of a root or home directory.",
  "unsupported-payload": "The shell command must be a string.",
  unreadable: "The command could not be read within the guard limits.",
};

let payload;
try {
  payload = JSON.parse(readFileSync(0, "utf8"));
} catch {
  process.exit(0);
}
if (
  !payload ||
  typeof payload !== "object" ||
  Array.isArray(payload) ||
  payload.tool_name !== "Bash"
)
  process.exit(0);
let rule;
try {
  rule =
    typeof payload.tool_input?.command === "string"
      ? commandRule(payload.tool_input.command)
      : "unsupported-payload";
} catch {
  rule = "unreadable";
}
if (rule) {
  process.stderr.write(`Forge guard refused (${rule}): ${reasons[rule]}\n`);
  process.exit(2);
}
