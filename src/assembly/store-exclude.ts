import { setTimeout as sleep } from "node:timers/promises";
import { addMissingLine } from "../adapters/fs/clone-files.ts";
import { realpath } from "../adapters/fs/index.ts";
import { nearestCheckoutRoot } from "../adapters/vcs-git/index.ts";
import type { Warning } from "../generated/types.ts";
import type { ProcessPort } from "../ports/process.ts";
import { localGitEnv } from "./local-git.ts";

const STORE = ".forge/state.sqlite";
const STORE_FILES = ["", "-journal", "-wal", "-shm"].map((end) => STORE + end);
const RETRY_WAITS_MS = [50, 50, 100];

export async function excludeStore(
  root: string,
  port: ProcessPort,
  environment: Readonly<Record<string, string | undefined>>,
  files: readonly string[] = STORE_FILES,
  rules: readonly string[] = [`${STORE}*`],
  write: typeof addMissingLine = addMissingLine,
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
    (await git(["check-ignore", "--no-index", "--", ...files], 1))
      .split(/\r?\n/)
      .filter(Boolean).length === files.length;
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
    if (!common || prefix === undefined || rest.join("") !== "")
      throw new Error("Git reported an unexpected layout");
    const folder = prefix.replace(/[\\*?[]/g, "\\$&");
    let covered = await ignored().catch(() => undefined);
    for (const wait of [0, ...RETRY_WAITS_MS]) {
      if (covered) break;
      if (wait) await sleep(wait);
      try {
        if (covered === false)
          for (const rule of rules)
            write(realpath(common), "info/exclude", `/${folder}${rule}`);
        covered = await ignored();
      } catch {
        covered = await ignored().catch(() => undefined);
      }
    }
    if (!covered) throw new Error("Git did not confirm the ignore rules");
    if ((await git(["ls-files", "--", ...files])) === "") return undefined;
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
