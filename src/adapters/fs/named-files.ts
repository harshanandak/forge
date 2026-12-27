import { ForgeFailure } from "../../contract/failure.ts";
import { refuse } from "../../core/trust/index.ts";
import { entryKind, nodeConfigFiles } from "./index.ts";

const MAX_FILES = 2_000;
const MAX_FILE_BYTES = 1_048_576;
const MAX_TOTAL_BYTES = 32 * MAX_FILE_BYTES;

function refuseUnnamed(top: string, error: unknown): never {
  if (error instanceof ForgeFailure && error.error.code === "LIMIT_EXCEEDED")
    refuse(
      "LIMIT_EXCEEDED",
      `${top} goes over a limit: 1 MB for one file, 2,000 files or 32 MB in all.`,
    );
  return refuse(
    "INPUT_INVALID",
    `Replace every link, special file or unreadable file under ${top} with a regular file.`,
  );
}

export function readNamedFiles(
  root: string,
  names: {
    readonly folders: readonly string[];
    readonly files: readonly string[];
  },
): ReadonlyMap<string, Uint8Array> {
  const project = nodeConfigFiles(root, { strict: true });
  const files = new Map<string, Uint8Array>();
  let total = 0;
  const visit = (path: string, kind: string): void => {
    if (kind === "directory") {
      for (const name of project.list(path, MAX_FILES))
        visit(`${path}/${name}`, entryKind(root, `${path}/${name}`));
      return;
    }
    const bytes = kind === "file" && project.read(path, MAX_FILE_BYTES);
    if (!bytes) throw new Error("not a readable regular file");
    total += bytes.byteLength;
    if (files.size >= MAX_FILES || total > MAX_TOTAL_BYTES)
      refuse("LIMIT_EXCEEDED", "Too many files or bytes.");
    files.set(path, bytes);
  };
  for (const [group, expected] of [
    [names.folders, "directory"],
    [names.files, "file"],
  ] as const)
    for (const top of group) {
      let kind: string;
      try {
        kind = entryKind(root, top);
      } catch (error) {
        refuseUnnamed(top, error);
      }
      if (kind === "missing") continue;
      if (kind !== expected)
        refuse("INPUT_INVALID", `${top} must be a regular ${expected}.`);
      try {
        visit(top, kind);
      } catch (error) {
        refuseUnnamed(top, error);
      }
    }
  return files;
}
