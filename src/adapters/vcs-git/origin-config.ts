const HEADER = /^\[([a-z][a-z0-9-]*)(?:[ \t]+"([^"\\]*)")?\]$/i;
const KEY = /^([a-z][a-z0-9-]*)/i;
const UNUSUAL_TEXT = /[\0\uFFFD]|\r(?!\n)/;
const ACCOUNTS_INCLUDE = "forge/accounts.gitconfig";
const GIT_BOOLEAN = /^(?:true|false|yes|no|on|off|0|1)$/i;
const CORE_BOOLEANS = new Set([
  "filemode",
  "logallrefupdates",
  "symlinks",
  "ignorecase",
  "precomposeunicode",
  "protectntfs",
  "protecthfs",
  "fscache",
  "longpaths",
]);

function trimAsciiSpace(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && (text[start] === " " || text[start] === "\t"))
    start += 1;
  while (end > start && (text[end - 1] === " " || text[end - 1] === "\t"))
    end -= 1;
  return text.slice(start, end);
}

function parseSetting(
  line: string,
): { readonly name: string; readonly value: string } | undefined {
  const key = KEY.exec(line);
  if (key === null) return undefined;
  let index = key[1]!.length;
  while (index < line.length && (line[index] === " " || line[index] === "\t"))
    index += 1;
  if (index === line.length || line[index] === "#" || line[index] === ";")
    return { name: key[1]!.toLowerCase(), value: "" };
  if (line[index] !== "=") return undefined;
  index += 1;
  while (index < line.length && (line[index] === " " || line[index] === "\t"))
    index += 1;
  const start = index;
  let end = index;
  let quoted = false;
  while (index < line.length) {
    const ch = line[index]!;
    if (ch === "\\") {
      const next = line[index + 1];
      if (
        next !== '"' &&
        next !== "\\" &&
        next !== "n" &&
        next !== "t" &&
        next !== "b"
      )
        return undefined;
      index += 2;
      end = index;
      continue;
    }
    if (ch === '"') {
      quoted = !quoted;
      index += 1;
      end = index;
      continue;
    }
    if (!quoted && (ch === "#" || ch === ";")) break;
    index += 1;
    if (quoted || (ch !== " " && ch !== "\t")) end = index;
  }
  if (quoted) return undefined;
  return { name: key[1]!.toLowerCase(), value: line.slice(start, end) };
}

function readPlainGitConfig(
  config: string,
  readIncluded: (path: string) => string,
  requireOriginUrl: boolean,
): { readonly ok: boolean; readonly originUrl: string | undefined } {
  let url: string | undefined;
  const readable = (text: string, nested: boolean): boolean => {
    if (UNUSUAL_TEXT.test(text)) return false;
    let section = "";
    for (const row of text.split(/\r?\n/)) {
      const line = trimAsciiSpace(row);
      if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
      const header = HEADER.exec(line);
      if (header !== null) {
        const name = header[1]!.toLowerCase();
        if (name === "extensions" || name === "includeif") return false;
        section = header[2] === undefined ? name : `${name}.${header[2]}`;
        continue;
      }
      const setting = parseSetting(line);
      if (setting === undefined) return false;
      const key = `${section}.${setting.name}`;
      const value = setting.value;
      if (key === "core.repositoryformatversion" && !/^[01]$/.test(value))
        return false;
      if (key === "core.bare") {
        if (requireOriginUrl) {
          if (!/^(?:true|false)$/i.test(value)) return false;
        } else if (!/^(?:false|no|off|0)$/i.test(value)) {
          return false;
        }
      }
      if (!requireOriginUrl && section === "core") {
        if (
          CORE_BOOLEANS.has(setting.name) &&
          value !== "" &&
          !GIT_BOOLEAN.test(value)
        )
          return false;
        if (
          setting.name === "autocrlf" &&
          value !== "" &&
          !/^(?:true|false|yes|no|on|off|0|1|input)$/i.test(value)
        )
          return false;
        if (setting.name === "abbrev" && !/^(?:auto|\d+)$/i.test(value))
          return false;
      }
      if (key === "core.worktree") return false;
      if (key === "include.path") {
        if (
          nested ||
          (value !== ACCOUNTS_INCLUDE && value !== `"${ACCOUNTS_INCLUDE}"`)
        )
          return false;
        if (!readable(readIncluded(ACCOUNTS_INCLUDE), true)) return false;
      }
      if (requireOriginUrl && key === "remote.origin.url") {
        if (!/^[^\s"\\]+$/.test(value)) return false;
        url = value;
      }
    }
    return true;
  };
  return { ok: readable(config, false), originUrl: url };
}

export function plainOriginUrl(
  config: string,
  readIncluded: (path: string) => string,
): string | undefined {
  const parsed = readPlainGitConfig(config, readIncluded, true);
  return parsed.ok ? parsed.originUrl : undefined;
}

export function isPlainNonBareConfig(
  config: string,
  readIncluded: (path: string) => string,
): boolean {
  return readPlainGitConfig(config, readIncluded, false).ok;
}
