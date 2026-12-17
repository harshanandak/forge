import { refuse } from "../../core/trust/index.ts";
import { entryKind, nodeConfigFiles } from "./index.ts";

const MAX_FILES = 2_000;
const MAX_FILE_BYTES = 1_048_576;
const MAX_TOTAL_BYTES = 32 * MAX_FILE_BYTES;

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
  const read = (path: string): void => {
    const bytes = project.read(path, MAX_FILE_BYTES);
    if (bytes === undefined)
      return refuse("INPUT_INVALID", `${path} was removed during the read.`);
    total += bytes.byteLength;
    if (files.size >= MAX_FILES || total > MAX_TOTAL_BYTES)
      refuse("LIMIT_EXCEEDED", "This folder holds too many files or bytes.");
    files.set(path, bytes);
  };
  const visit = (folder: string, top: string): void => {
    for (const name of project.list(folder, MAX_FILES)) {
      const path = `${folder}/${name}`;
      const kind = entryKind(root, path);
      if (kind === "directory") visit(path, top);
      else if (kind === "file") read(path);
      else
        refuse(
          "INPUT_INVALID",
          `Replace the link or special file under ${top} with a regular file.`,
        );
    }
  };
  const present = (name: string, expected: "file" | "directory"): boolean => {
    const kind = entryKind(root, name);
    if (kind === "missing") return false;
    if (kind !== expected)
      refuse("INPUT_INVALID", `${name} must be a regular ${expected}.`);
    return true;
  };
  for (const name of names.folders)
    if (present(name, "directory")) visit(name, name);
  for (const name of names.files) if (present(name, "file")) read(name);
  return files;
}
