import { win32 } from "node:path";

export const FORGE_PACKAGE = "@southbrick/forge";
const NEWEST_NAME_FIRST = ["forge-next", "forge"] as const;
const ASK_IDENTITY = "--version --json";
const FOLDERS_OFF_THE_SSH_PATH = [
  '"$HOME"/.local/bin',
  '"$HOME"/.nvm/versions/node/*/bin',
  "/usr/local/bin",
  "/opt/homebrew/bin",
];
const WITH_ITS_OWN_FOLDER_ON_PATH = 'PATH="${0%/*}:$PATH" exec "$0" "$@"';

export const POSIX_SEARCH: string = `sh -c '${[
  "tried=",
  ...NEWEST_NAME_FIRST.map((name) =>
    [
      `for f in "$(command -v ${name})" ${FOLDERS_OFF_THE_SSH_PATH.map((dir) => `${dir}/${name}`).join(" ")}; do`,
      '[ -f "$f" ] && [ -x "$f" ] || continue',
      'case "$tried" in *"|$f|"*) continue;; esac',
      'tried="$tried|$f|"',
      'echo "$f"',
    ].join("\n"),
  ).map((search) => `${search}\ndone`),
].join("\n")}'`;
export const WINDOWS_SEARCH: string = `where.exe ${NEWEST_NAME_FIRST.map((name) => `${name}.cmd`).join(" ")}`;

export type RemoteRun = (
  command: string,
) => Promise<
  { readonly exitCode: number | null; readonly stdout: string } | undefined
>;
export type RemoteProgram =
  | {
      readonly kind: "found";
      readonly path: string;
      readonly version: string;
      readonly doctor: string;
    }
  | {
      readonly kind: "missing";
      readonly probe?: boolean;
      readonly detail: string;
    };

const POSIX_PATH = /^\/(?:[^\p{C}'\\]{0,500}\/)?(?:forge-next|forge)$/u;
const WINDOWS_PATH =
  /^[a-z]:\\(?:[^\p{C}"]{0,500}\\)?(forge-next|forge)\.cmd$/iu;
const VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:[-+][0-9A-Za-z.+-]{1,64})?$/;

export function forgeVersion(text: string): string | undefined {
  try {
    const value = JSON.parse(text) as Record<string, unknown> | null;
    return typeof value?.version === "string" &&
      VERSION.test(value.version) &&
      (value.commit === null ||
        (typeof value.commit === "string" &&
          /^(?:[a-f0-9]{40}|unknown)$/.test(value.commit))) &&
      typeof value.dirty === "boolean"
      ? value.version
      : undefined;
  } catch {
    return undefined;
  }
}

export const programName = (path: string): string =>
  path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);

export async function findForge(run: RemoteRun): Promise<RemoteProgram> {
  const system = await run("uname -s");
  if (system === undefined || system.exitCode === 255)
    return {
      kind: "missing",
      detail:
        "Could not connect. Doctor connects without your SSH config or agent, so the host needs a known key and a key file without a passphrase.",
    };
  const posix =
    system.exitCode === 0 && /^[A-Za-z]+$/.test(system.stdout.trim());
  const listed = await run(posix ? POSIX_SEARCH : WINDOWS_SEARCH);
  const programs = new Map<string, string>();
  const hiddenCopies = new Set<string>();
  for (const line of listed?.stdout.split(/\r?\n/) ?? []) {
    if (posix && POSIX_PATH.test(line))
      programs.set(line, `sh -c '${WITH_ITS_OWN_FOLDER_ON_PATH}' '${line}'`);
    const name = posix ? undefined : WINDOWS_PATH.exec(line)?.[1];
    if (name === undefined) continue;
    const command = `${name.toLowerCase()}.cmd`;
    const first = [...programs].find(([, value]) => value === command);
    if (!first) programs.set(line, command);
    else if (
      win32.normalize(first[0]).toLowerCase() !==
      win32.normalize(line).toLowerCase()
    )
      hiddenCopies.add(command);
  }
  const ordered = NEWEST_NAME_FIRST.flatMap((name) =>
    [...programs].filter(([path]) =>
      path
        .toLowerCase()
        .replace(/\.cmd$/, "")
        .endsWith(name),
    ),
  );
  const unusable = new Set<string>();
  for (const [path, command] of ordered) {
    const answer = await run(`${command} ${ASK_IDENTITY}`);
    const version =
      answer?.exitCode === 0 ? forgeVersion(answer.stdout) : undefined;
    if (version !== undefined)
      return {
        kind: "found",
        path,
        version,
        doctor: `${command} doctor --json`,
      };
    const problem =
      answer === undefined
        ? "did not answer"
        : answer.exitCode === 0
          ? `is not ${FORGE_PACKAGE} or is too old to say so`
          : "failed when asked for its version";
    const hint =
      answer?.exitCode === 0 && hiddenCopies.has(command)
        ? " (it hides another launcher with the same name later on PATH)"
        : "";
    unusable.add(`${programName(path)} ${problem}${hint}`);
  }
  return {
    kind: "missing",
    ...(posix &&
      system.stdout.trim() === "Linux" &&
      listed?.exitCode === 0 && { probe: true }),
    detail:
      ordered.length === 0
        ? `Found neither ${NEWEST_NAME_FIRST.join(" nor ")} there. Install ${FORGE_PACKAGE} on that machine.`
        : `No program there could be used: ${[...unusable].join(", ")}. Install ${FORGE_PACKAGE} on that machine.`,
  };
}
