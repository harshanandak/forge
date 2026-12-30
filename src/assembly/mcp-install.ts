import { requireAgentConfig } from "../registration.ts";
import { fileURLToPath } from "node:url";
import { join, isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseJsonWithUniqueNames } from "../contract/json-unique-names.ts";
import {
  createPrivateDirectory,
  inspect,
  readSameBytes,
  errorCode,
  writePrivateTextAtomic,
} from "../adapters/fs/durable-io.ts";

function read(path: string) {
  const info = inspect(path);
  if (!info) return undefined;
  if (!info.isFile()) throw new Error();
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    readSameBytes(path, info),
  );
}

function member(text: string, start: number, key: string) {
  const tokens = /"(?:\\.|[^"\\])*"|[{}[\],:]|[^\s{}[\],:"]+/g;
  tokens.lastIndex = start + 1;
  let depth = 0;
  let value = -1;
  let end = start + 1;
  let name = true;
  for (let token = tokens.exec(text); token; token = tokens.exec(text)) {
    const part = token[0];
    if (depth === 0) {
      if (part === "}" || part === ",") {
        if (value >= 0 || part === "}") return { value, end };
        name = true;
        continue;
      }
      if (name) {
        name = false;
        if (JSON.parse(part) === key) {
          tokens.exec(text);
          value = tokens.lastIndex + text.slice(tokens.lastIndex).search(/\S/);
        }
      }
    }
    if (part === "{" || part === "[") depth++;
    if (part === "}" || part === "]") depth--;
    end = tokens.lastIndex;
  }
  throw new Error();
}

function patch(text: string, entry: object) {
  const root = parseJsonWithUniqueNames(text);
  if (!requireAgentConfig().isPlainObject(root)) throw new Error();
  const servers = root.mcpServers;
  if (servers !== undefined && !requireAgentConfig().isPlainObject(servers))
    throw new Error();
  const container = member(text, text.indexOf("{"), "mcpServers").value;
  const start = container < 0 ? text.indexOf("{") : container;
  const key = container < 0 ? "mcpServers" : "forge";
  const { value, end } = member(text, start, key);
  const line = text.includes("\r\n") ? "\r\n" : "\n";
  const indent = /\n([ \t]+)"/.exec(text)?.[1] ?? "";
  const prefix = indent.repeat(container < 0 ? 1 : 2);
  const payload = container < 0 ? { forge: entry } : entry;
  const encoded = JSON.stringify(payload, null, indent).replaceAll(
    "\n",
    line + prefix,
  );
  const addition =
    (end > start + 1 ? "," : "") +
    (indent ? line + prefix : "") +
    JSON.stringify(key) +
    (indent ? ": " : ":") +
    encoded;
  const next =
    (value < 0
      ? text.slice(0, end) + addition
      : text.slice(0, value) + encoded) + text.slice(end);
  if (
    !isDeepStrictEqual(
      parseJsonWithUniqueNames(next),
      requireAgentConfig().writeNestedKey(root, ["mcpServers", "forge"], entry),
    )
  )
    throw new Error();
  return { next, current: servers?.forge };
}

export function installMcp(
  input: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): {
  path?: string;
  entry: { command: string; args: string[] };
  instructions: string;
  action: string;
} {
  const entry = {
    command: process.execPath,
    args: [
      fileURLToPath(new URL("../../bin/forge.js", import.meta.url)),
      "--mcp",
    ],
  };
  if (input.client === "t3-code") {
    const instructions =
      "In T3 Code, open Settings > Tools and add a stdio server named forge with this command and arguments: " +
      JSON.stringify(entry) +
      ". Start a new agent session. To undo, remove that server in Settings > Tools.";
    if (input.apply === true || input.replace === true)
      throw new Error(
        "T3 Code does not support --apply or --replace. Run the command without them for the manual steps.",
      );
    return { action: "manual", entry, instructions };
  }
  const home = process.platform === "win32" ? env.USERPROFILE : env.HOME;
  if (!home || !isAbsolute(home))
    throw new Error("An absolute home directory is required.");
  const base = join(home, ".cursor");
  const path = join(base, "mcp.json");
  const instructions =
    "Close Cursor before applying, then restart it. Undo by removing mcpServers.forge.";
  const manual =
    " To add the entry by hand, use the command and arguments from forge mcp install --client t3-code.";
  requireAgentConfig();
  let plan;
  let before;
  try {
    before = read(path);
    plan = patch(before ?? '{\n  "mcpServers": {}\n}\n', entry);
  } catch {
    throw new Error(
      "~/.cursor/mcp.json must be readable strict JSON with unique keys and an object for mcpServers. Nothing was changed." +
        manual,
    );
  }
  const same = isDeepStrictEqual(plan.current, entry);
  if (!same && plan.current !== undefined && input.replace !== true)
    throw new Error(
      "~/.cursor/mcp.json already has a different Forge entry. It was kept. Use --replace to overwrite it." +
        manual,
    );
  const result = { path, entry, instructions };
  if (same || input.apply !== true)
    return { ...result, action: same ? "unchanged" : "preview" };
  try {
    try {
      createPrivateDirectory(base);
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    }
    if (!inspect(base)?.isDirectory()) throw new Error();
    if (read(path) !== before) throw new Error();
    writePrivateTextAtomic(path, plan.next);
  } catch {
    throw new Error(
      "~/.cursor/mcp.json changed or could not be written safely. Preview again." +
        manual,
    );
  }
  return { ...result, action: "installed" };
}
