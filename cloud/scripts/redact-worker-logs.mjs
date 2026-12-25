import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";

const TOP_LEVEL_LOG = /^(?:wrangler|oauth)-[A-Za-z0-9._-]+\.log$/;
const NESTED_LOGS = [
  ["tester-journey", "wrangler-tester.log"],
  ["two-agent-memory", "two-agent-worker.log"],
];
const EXPORT_MARKER =
  /"tables"\s*:\s*\{|"state_records"\s*:\s*\[|"state_events"\s*:\s*\[/;

const BINDING_ROW = /\benv\.[A-Za-z0-9_]+(?=\W)/;
const BINDING_VALUE = /(\benv\.[A-Za-z0-9_]+\s*\().*$/;

const REDACTIONS = [
  [/\bf[cp]t_[0-9a-f]{8,}\.[A-Za-z0-9_-]{8,}/gi, "[REDACTED]"],
  [
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
    "[REDACTED]",
  ],
  [/\b((?:proxy-)?authorization\s*[:=]\s*)[^\r\n]+/gi, "$1[REDACTED]"],
  [/\b((?:set-)?cookie\s*[:=]\s*)[^\r\n]+/gi, "$1[REDACTED]"],
  [/\b(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]"],
  [
    /(--var\s+[A-Z0-9_]*(?:TOKEN|SECRET|KEY)[A-Z0-9_]*\s*[:=]\s*)[^\s"',;\r\n]+/gi,
    "$1[REDACTED]",
  ],
  [
    /([?&](?:code|state|token|access_token|refresh_token|id_token|client_secret|secret|key|api_key|auth|signature|sig)=)[^&\s"'<>)}\]]+/gi,
    "$1[REDACTED]",
  ],
  [
    /(["']?(?:ADMIN_TOKEN|V3_SEAL_KEY|CLOUD_KEK_[A-Z0-9_]*|DEVICE_LOGIN_HMAC_KEY|access_token|refresh_token|id_token|client_secret|code_verifier|api_key|private_key|signing_key|seal_key|encryption_key|hmac_key|secret_key|secret|token|password|authorization|cookie|set-cookie|session_id|session_token|forge_token|x-forge-token|x-api-key)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&,;"'}\]\r\n]+)/gi,
    '$1"[REDACTED]"',
  ],
];

const MACHINE_PATH =
  /(?<![\w.\]/-])(?:file:\/\/\/?)?(?:[A-Za-z]:[\\/]|\/(?:Users|home|mnt|opt|private|root|tmp|usr|var)\/)[^\s"'`<>|()]*/g;

function redactPaths(line, roots) {
  let out = line;
  for (const [root, label] of roots) {
    const slashed = root.replaceAll("\\", "/");
    for (const spelling of [root, slashed, encodeURI(slashed)])
      out = out.replaceAll(spelling, label);
  }
  return out.replace(MACHINE_PATH, "[path]");
}

function machineRoots() {
  return [
    [process.env.RUNNER_TEMP, "[temp]"],
    [process.env.GITHUB_WORKSPACE, "[checkout]"],
    [homedir(), "[home]"],
  ]
    .filter(([root]) => root && root.length > 1)
    .sort(([a], [b]) => b.length - a.length);
}

export function redactText(text, extraValues = [], roots = []) {
  let afterBinding = false;
  return stripVTControlCharacters(text)
    .split(/\r?\n/)
    .map((line) => {
      const wrappedValue = afterBinding && /^\s+\S/.test(line);
      const bindingRow = BINDING_ROW.test(line);
      afterBinding = bindingRow || wrappedValue;
      if (EXPORT_MARKER.test(line)) return "[REDACTED_EXPORT_CONTENT]";
      if (wrappedValue && !bindingRow) return "  [REDACTED]";
      let out = line.replace(BINDING_VALUE, "$1[REDACTED])");
      for (const secret of extraValues) {
        if (secret) out = out.replaceAll(secret, "[REDACTED]");
      }
      for (const [pattern, replacement] of REDACTIONS) {
        out = out.replace(pattern, replacement);
      }
      return redactPaths(out, roots);
    })
    .join("\n");
}

function isRegularFile(path) {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

export function listWorkerLogs(runnerTemp) {
  const files = [];
  if (existsSync(runnerTemp)) {
    for (const entry of readdirSync(runnerTemp).sort()) {
      if (!TOP_LEVEL_LOG.test(entry)) continue;
      const source = join(runnerTemp, entry);
      if (isRegularFile(source)) files.push({ name: entry, source });
    }
  }
  for (const parts of NESTED_LOGS) {
    const source = join(runnerTemp, ...parts);
    if (isRegularFile(source)) files.push({ name: parts.at(-1), source });
  }
  return files;
}

export function redactWorkerLogs(
  runnerTemp,
  outDir,
  extraValues = [],
  roots = [],
) {
  rmSync(outDir, { recursive: true, force: true });
  const files = listWorkerLogs(runnerTemp);
  if (files.length === 0) return [];
  mkdirSync(outDir, { recursive: true });
  for (const file of files) {
    const content = readFileSync(file.source, "utf8");
    writeFileSync(
      join(outDir, file.name),
      redactText(content, extraValues, roots),
    );
  }
  return files.map((file) => file.name);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const [runnerTemp, outDir] = process.argv.slice(2);
  if (!runnerTemp || !outDir) {
    console.error("usage: redact-worker-logs.mjs <runnerTemp> <outDir>");
    process.exit(1);
  }
  const extraValues = [process.env.CLOUD_ADMIN_TOKEN].filter(Boolean);
  redactWorkerLogs(runnerTemp, outDir, extraValues, machineRoots());
}
