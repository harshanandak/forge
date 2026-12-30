import { promisorConfigPattern } from "../../contract/git-config.ts";
import type { FilesService as Files } from "../../assembly/providers.ts";

const promisor = new RegExp(promisorConfigPattern, "i");

type Read = (args: string[], cwd: string) => Promise<string>;

export async function checkLaneModules(
  files: Pick<Files, "lane" | "list" | "inspect" | "roots" | "safeLanePath">,
  lane: string,
  lanes: string,
  index: string,
  storage: string | undefined,
  read: Read,
  refuse: (message: string) => never,
): Promise<boolean> {
  let remaining = 128;
  const options =
    "--no-optional-locks --no-replace-objects -c core.hooksPath=/dev/null -c core.fsmonitor=false -c submodule.recurse=false".split(
      " ",
    );
  const check = async (path: string, depth: number, directory?: string) => {
    if (--remaining < 0 || depth > 8)
      return refuse(path + ": submodule inspection limit exceeded");
    const cwd = directory ? lane : lane + "/" + path;
    const location = directory
      ? ["--git-dir=" + directory, "--work-tree=" + lane]
      : [];
    const git = async (...args: string[]) => {
      try {
        return await read([...options, ...location, ...args], cwd);
      } catch {
        return refuse(
          `${path}: cannot read submodule (${args[0]} failed). Repair it or move its work before closing`,
        );
      }
    };
    const state = directory ? "worktree" : files.lane(lane, lanes, path);
    if (state === "missing" || state === "empty") return;
    if (
      state !== "worktree" ||
      (!directory && (await git("rev-parse", "--show-prefix")))
    )
      refuse(
        path +
          ": cannot read submodule checkout. Initialize it or move its work before closing",
      );
    const keys = (await git("config", "--name-only", "--list", "-z")).split(
      "\0",
    );
    if (keys.some((key) => promisor.test(key))) {
      try {
        await read(["--no-lazy-fetch", "--version"], cwd);
      } catch {
        refuse(path + ": partial submodule clones require Git 2.45 or later");
      }
    }
    if (
      await git(
        ..."rev-list --max-count=1 HEAD --branches --tags --not --remotes".split(
          " ",
        ),
      )
    )
      refuse(
        path +
          ": push or move local submodule commits before closing. Tagged commits must be on a remote branch",
      );
    if (await git("for-each-ref", "--format=%(objectname)", "refs/stash"))
      refuse(path + ": move the submodule stash before closing");
    if (directory) return;
    const filters = keys.filter((key) =>
      /^filter\..+\.(clean|process|required)$/i.test(key),
    );
    if (filters.length > 64) refuse(path + ": too many submodule filters");
    const nested = await git("ls-files", "--stage", "-v", "-z");
    await walk(nested, path + "/", depth + 1);
    if (
      nested.split("\0").some((row) => /^[a-zS] /.test(row)) ||
      (await git(
        ...filters.flatMap((key) => [
          "-c",
          key + "=" + (key.endsWith(".required") ? "false" : ""),
        ]),
        "status",
        "--porcelain",
        "--ignore-submodules=dirty",
        "--untracked-files=all",
      ))
    )
      refuse(
        path + ": move uncommitted or untracked submodule files before closing",
      );
  };
  async function walk(entries: string, prefix: string, depth: number) {
    let found = false;
    for (const row of entries.split("\0")) {
      if (!/^(?:. )?160000 /.test(row)) continue;
      const path = prefix + row.slice(row.indexOf("\t") + 1);
      if (
        !row.includes("\t") ||
        path.includes("\ufffd") ||
        files.safeLanePath?.(path, true) === false
      )
        refuse(path + ": unreadable submodule path");
      await check(path, depth);
      found = true;
    }
    return found;
  }
  async function retained(folder: string, prefix: string, depth: number) {
    if (depth > 8) refuse(prefix + ": submodule directory depth exceeded");
    for (const name of files.list(folder, 128, "common")) {
      const child = folder + "/" + name;
      const path = prefix + name;
      if (files.inspect(child + "/HEAD", "common")) {
        await check(path, depth, files.roots.common + "/" + child);
        if (files.inspect(child + "/modules", "common"))
          await retained(child + "/modules", path + "/", depth + 1);
      } else {
        if (
          --remaining < 0 ||
          files.inspect(child + "/config", "common") ||
          files.inspect(child + "/objects", "common")
        )
          refuse(path + ": cannot verify retained submodule data");
        await retained(child, path + "/", depth + 1);
      }
    }
  }
  const linked = await walk(index, "", 1);
  if (storage) await retained(storage, "", 1);
  return linked || !!storage;
}
