const SAFE_ENV =
  /^(PATH|PATHEXT|SystemRoot|WINDIR|ComSpec|TEMP|TMP|TMPDIR|HOME|USERPROFILE|APPDATA|LOCALAPPDATA)$/i;

export function localGitEnv(
  env: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> {
  const safe = Object.entries(env).filter(
    (entry): entry is [string, string] =>
      entry[1] !== undefined && SAFE_ENV.test(entry[0]),
  );
  return {
    ...Object.fromEntries(safe),
    GIT_LITERAL_PATHSPECS: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "core.fsmonitor",
    GIT_CONFIG_VALUE_0: "false",
    GIT_CONFIG_KEY_1: "log.showSignature",
    GIT_CONFIG_VALUE_1: "false",
  };
}

export const filterAttributeArgs = (
  paths: readonly string[],
): readonly string[] => ["check-attr", "-z", "filter", "--", ...paths];

export function filteredPaths(output: string): ReadonlySet<string> {
  const fields = output.split("\0");
  return new Set(
    fields.filter(
      (_, at) =>
        at % 3 === 0 &&
        !["unspecified", "unset", "set", undefined].includes(fields[at + 2]),
    ),
  );
}
