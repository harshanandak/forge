import { chmodSync, statSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createCloneFiles } from "../adapters/fs/clone-files.ts";
import { realpath } from "../adapters/fs/index.ts";
import { nearestCheckoutRoot } from "../adapters/vcs-git/index.ts";
import type { Warning } from "../generated/types.ts";
import type { ProcessPort } from "../ports/process.ts";
import { localGitEnv } from "./local-git.ts";

const STORE = ".forge/state.sqlite";
const STORE_FILES = ["", "-journal", "-wal", "-shm"].map((end) => STORE + end);
const EXCLUDE = "info/exclude";
const RETRY_WAITS_MS = [50, 50, 100];

function addRule(common: string, rule: string): void {
  const files = createCloneFiles({
    projectRoot: common,
    gitDirectory: common,
    commonDirectory: common,
    read: true,
    write: true,
    signal: new AbortController().signal,
  });
  const before = files.read(EXCLUDE, 1_048_576, "common") ?? null;
  if (before?.split(/\r?\n/).includes(rule)) return;
  const path = join(common, EXCLUDE);
  const mode = before === null ? 0o600 : statSync(path).mode & 0o777;
  if ((mode & 0o200) === 0) throw new Error("The exclude file is read-only");
  const gap = !before || before.endsWith("\n") ? "" : "\n";
  files.write(EXCLUDE, `${before ?? ""}${gap}${rule}\n`, {
    area: "common",
    expected: before,
  });
  chmodSync(path, mode);
}

async function addRuleWhenFree(common: string, rule: string): Promise<void> {
  for (const wait of RETRY_WAITS_MS)
    try {
      return addRule(common, rule);
    } catch {
      await sleep(wait);
    }
  addRule(common, rule);
}

/** Keeps a project's live store out of Git through the repository's local exclude file. */
export async function excludeStore(
  root: string,
  port: ProcessPort,
  environment: Readonly<Record<string, string | undefined>>,
): Promise<Warning | undefined> {
  if (nearestCheckoutRoot(root) === undefined) return undefined;
  const config = environment["XDG_CONFIG_HOME"];
  const env = {
    ...localGitEnv(environment),
    GIT_LITERAL_PATHSPECS: "0",
    ...(config && { XDG_CONFIG_HOME: config }),
  };
  async function git(args: readonly string[], none = 0): Promise<string> {
    const executable = port.resolve("git", env);
    if (executable.kind !== "resolved") throw new Error(executable.reason);
    const options = {
      cwd: root,
      env,
      timeoutMs: 5_000,
      maxOutputBytes: 65_536,
    };
    const result = await port.run(executable, args, options);
    if ((result.exitCode !== 0 && result.exitCode !== none) || result.truncated)
      throw new Error("Git could not answer");
    return result.stdout;
  }
  const ignored = async () =>
    (await git(["check-ignore", "--no-index", "--", ...STORE_FILES], 1))
      .split(/\r?\n/)
      .filter(Boolean).length === STORE_FILES.length;
  try {
    const layout = [
      "--is-inside-work-tree",
      "--git-common-dir",
      "--show-prefix",
    ];
    const [inside, common, prefix, ...rest] = (
      await git(["rev-parse", "--path-format=absolute", ...layout])
    ).split(/\r?\n/);
    if (inside === "false") return undefined;
    if (!(await ignored())) {
      if (!common || prefix === undefined || rest.join("") !== "")
        throw new Error("Git reported an unexpected layout");
      const folder = prefix.replace(/[\\*?[]/g, "\\$&");
      await addRuleWhenFree(realpath(common), `/${folder}${STORE}*`);
      if (!(await ignored())) throw new Error("Another rule wins");
    }
    if ((await git(["ls-files", "--", ...STORE_FILES])) === "")
      return undefined;
    return {
      code: "STORE_TRACKED",
      message: `Git already tracks the project store, so ignore rules do not apply to it. Run \`git rm --cached -- "${STORE}*"\` in the project folder, then commit.`,
    };
  } catch {
    return {
      code: "STORE_NOT_IGNORED",
      message: `Forge could not make Git ignore the project store, so \`git add\` may stage its issues, comments and memory. Add /${STORE}* to the .gitignore in the project folder.`,
    };
  }
}
