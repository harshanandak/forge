import {
  discardCheckout,
  entryKind,
  removeEmptyParents,
} from "../../adapters/fs/index.ts";
import { secretShape } from "../../blocks/agent-config/secrets.ts";
import * as sync from "./git-sync.ts";

export async function prepareUndo(
  root: string,
  before: string,
  target: string,
): Promise<() => Promise<string>> {
  const options = ["--no-replace-objects", "-c", "core.hooksPath=/dev/null"];
  const git = await sync.readGit(root, 55000, options, undefined, "device");
  const run = async (...args: string[]) => {
    const r = await git.run(args[0]!, args);
    sync.mustSucceed(args[0]!, r);
    if (r.truncated || r.stdout.includes("\uFFFD"))
      sync.stepFailure(args[0]!, r);
    return r.stdout;
  };
  const top = (await run("rev-parse", "--show-toplevel")).replace(/\r?\n$/, "");
  options.push("-C", top);
  const diff = ["diff-tree", "-r", "-z", "--no-renames", "--no-abbrev"];
  const fields = (await run(...diff, before, target)).split("\0");
  const changes = fields
    .filter((_, i) => i % 2 === 1)
    .map((path, i) => {
      const [, , old, next, status] = fields[i * 2]!.split(" ");
      const parts = path.split("/");
      parts.pop();
      let folder = "";
      for (let j = 1; j <= parts.length; j++) {
        const parent = parts.slice(0, j).join("/");
        if (entryKind(top, parent) !== "directory") {
          folder = parent;
          break;
        }
      }
      return { path, old: old!, next: next!, status, folder };
    });
  return async () => {
    const left = new Set<string>();
    if ((await sync.commitSha(git)) !== before)
      return "HEAD moved. Inspect git status before retrying.";
    const paths = changes.map((c) => c.path);
    await sync.refuseFilteredPaths(git, paths, "pulling", before);
    await sync.refuseFilteredPaths(git, paths, "pulling");
    const display = (list: string[]) =>
      JSON.stringify(list.map((p) => (secretShape(p) ? "[redacted]" : p)));
    try {
      await run("read-tree", before);
    } catch {
      return `Recovery failed. Inspect the Git index and ${display(paths)}.`;
    }
    for (const { path, old, next, folder, status } of changes) {
      try {
        if (status !== "D") discardCheckout(top, path, old, next);
        if (folder) removeEmptyParents(top, path, folder);
      } catch {
        left.add(path);
      }
    }
    for (const { path, status } of changes) {
      try {
        if (status !== "A" && entryKind(top, path) === "missing")
          await run("checkout-index", "--", path);
      } catch {
        left.add(path);
      }
    }
    const hint =
      process.platform === "win32" &&
      paths.some((p) => top.length + p.length >= 259)
        ? " A path may be too long for Windows."
        : "";
    return (
      (left.size
        ? `Inspect these paths before retrying: ${display([...left])}`
        : "Nothing changed.") + hint
    );
  };
}
