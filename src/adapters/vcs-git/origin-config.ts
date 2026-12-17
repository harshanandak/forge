const HEADER = /^\[([a-z][a-z0-9-]*)(?:[ \t]+"([^"\\]*)")?\]$/i;
const SETTING =
  /^([a-z][a-z0-9-]*)[ \t]*(?:=[ \t]*((?:[^"\\;#]|\\["\\ntb]|"(?:[^"\\]|\\["\\ntb])*")*)(?:[;#].*)?)?$/i;
const UNUSUAL_TEXT = /[\0\uFFFD]|\r(?!\n)/;
const ACCOUNTS_INCLUDE = "forge/accounts.gitconfig";

export function plainOriginUrl(
  config: string,
  readIncluded: (path: string) => string,
): string | undefined {
  let url: string | undefined;
  const readable = (text: string, nested: boolean): boolean => {
    if (UNUSUAL_TEXT.test(text)) return false;
    let section = "";
    for (const row of text.split(/\r?\n/)) {
      const line = row.replace(/^[ \t]+|[ \t]+$/g, "");
      if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
      const header = HEADER.exec(line);
      if (header !== null) {
        const name = header[1]!.toLowerCase();
        if (name === "extensions" || name === "includeif") return false;
        section = header[2] === undefined ? name : `${name}.${header[2]}`;
        continue;
      }
      const setting = SETTING.exec(line);
      if (setting === null) return false;
      const key = `${section}.${setting[1]!.toLowerCase()}`;
      const value = setting[2]?.trimEnd() ?? "";
      if (key === "core.repositoryformatversion" && !/^[01]$/.test(value))
        return false;
      if (key === "core.bare" && !/^(?:true|false)$/i.test(value)) return false;
      if (key === "core.worktree") return false;
      if (key === "include.path") {
        if (nested || value.replaceAll('"', "") !== ACCOUNTS_INCLUDE)
          return false;
        if (!readable(readIncluded(ACCOUNTS_INCLUDE), true)) return false;
      }
      if (key === "remote.origin.url") {
        if (!/^[^\s"\\]+$/.test(value)) return false;
        url = value;
      }
    }
    return true;
  };
  return readable(config, false) ? url : undefined;
}
