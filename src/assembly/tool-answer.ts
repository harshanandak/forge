import { Buffer } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { onlyOwnerCanReplaceEntries } from "../adapters/store-sqlite/file-ops.ts";
import { followLinks } from "../adapters/fs/index.ts";
import { dirname, join, resolve } from "node:path";
import {
  createPrivateDirectory,
  inspect,
  privateNames,
  sameFile,
  removeSameEntry,
  removePrivateDirectory,
  writePrivateTextAtomic,
} from "../adapters/fs/durable-io.ts";
import { windowsPrivateFiles } from "../adapters/process/windows-acl.ts";
import {
  privateEntry,
  privateFileGuard,
} from "../adapters/store-sqlite/private-files.ts";
import {
  prepareWindowsDevicePath,
  UnsafeDeviceAncestor,
} from "../adapters/store-sqlite/windows-device-path.ts";
import { writeToken } from "./private-token.ts";

const uuid =
  "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const answer = "^answer-" + uuid + "\\.json";
const pattern = new RegExp(answer + "$");
const temporary = new RegExp(answer + "\\." + uuid + "\\.tmp$");
type Guard = ReturnType<typeof privateFileGuard>;
function cleanStage(path: string, cutoff: bigint, guard: Guard) {
  const stage = inspect(path);
  if (!stage?.isDirectory() || stage.mtimeMs >= cutoff || !guard.holdDirectory)
    return;
  const unchanged = () => {
    const current = inspect(path);
    return current?.isDirectory() && sameFile(current, stage);
  };
  const release = guard.holdDirectory(path);
  try {
    if (!unchanged()) return;
    const names = privateNames(path);
    if (names.length) {
      if (names.length !== 1 || names[0] !== "entry") return;
      const entry = join(path, "entry");
      const info = inspect(entry);
      if (
        !info?.isFile() ||
        info.mtimeMs >= cutoff ||
        !removeSameEntry(entry, info)
      )
        return;
    }
  } finally {
    release();
  }
  if (unchanged()) removePrivateDirectory(path);
}
function attempt<T>(run: () => T) {
  try {
    return run();
  } catch {
    return undefined;
  }
}
class NoRoom extends Error {}
function makeRoom(folder: string, bytes: number, guard?: Guard) {
  const cutoff = BigInt(Date.now() - 86400000);
  const files = (attempt(() => privateNames(folder)) ?? [])
    .flatMap(
      (name) =>
        attempt(() => {
          const path = join(folder, name);
          if (guard && /^\.private-[a-zA-Z0-9]{6}$/.test(name))
            cleanStage(path, cutoff, guard);
          if (!guard && temporary.test(name)) {
            const info = inspect(path);
            if (info?.isFile() && info.mtimeMs < cutoff)
              removeSameEntry(path, info);
          }
          if (!pattern.test(name)) return [];
          const info = inspect(path);
          return info?.isFile() && info.nlink === 1n ? [{ path, info }] : [];
        }) ?? [],
    )
    .sort((a, b) => Number(a.info.mtimeNs - b.info.mtimeNs));
  let total = files.reduce((sum, file) => sum + file.info.size, BigInt(bytes));
  for (const { path, info } of files) {
    if (info.mtimeMs >= cutoff && total <= 67108864n) break;
    if (
      attempt(() => removeSameEntry(path, info)) ||
      attempt(() => !inspect(path))
    )
      total -= info.size;
  }
  if (total > 67108864n) throw new NoRoom();
}

class UnsafeParent extends Error {}

function ensure(path: string) {
  if (privateEntry(path, true)) return;
  try {
    createPrivateDirectory(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (!privateEntry(path, true)) throw new UnsafeParent();
}
function save(input: string, json: string, bytes: number) {
  const guard =
    process.platform === "win32"
      ? privateFileGuard(windowsPrivateFiles(), { requireOwner: true })
      : undefined;
  const folder = join(resolve(input), "tool-answers");
  const held = guard
    ? prepareWindowsDevicePath(folder, guard, false, undefined, dirname(folder))
    : undefined;
  try {
    let directory = held?.root;
    if (directory && guard) guard.directory(directory);
    else {
      const uid = BigInt(process.geteuid!());
      const safe = (path: string) => onlyOwnerCanReplaceEntries(path, uid);
      const root = followLinks(input, (link) => {
        const owner = inspect(link)?.uid;
        if ((owner !== uid && owner !== 0n) || !safe(dirname(link)))
          throw new UnsafeParent();
      });
      const missing: string[] = [];
      let base = root;
      while (!inspect(base) && dirname(base) !== base) {
        missing.unshift(base);
        base = dirname(base);
      }
      if (!safe(missing.length ? base : dirname(root)))
        throw new UnsafeParent();
      for (const path of missing) ensure(path);
      const parent = inspect(root);
      if (
        !parent?.isDirectory() ||
        parent.uid !== uid ||
        (parent.mode & 0o022n) !== 0n
      )
        throw new UnsafeParent();
      directory = join(root, "tool-answers");
      ensure(directory);
    }
    makeRoom(directory, bytes, guard);
    const name = "answer-" + randomUUID() + ".json";
    const path = join(directory, name);
    if (guard) writeToken(directory, path, Buffer.from(json)).release();
    else writePrivateTextAtomic(path, json, undefined, "exclusive");
    return join("tool-answers", name);
  } finally {
    held?.close();
  }
}

type Fields = Readonly<Record<string, unknown>>;
function preview(result: Fields, json: string) {
  const prefix = Buffer.alloc(32768);
  let used = 0;
  if (Array.isArray(result.content)) {
    for (const item of result.content as unknown[]) {
      const text = (item as Fields | null)?.text;
      if (typeof text !== "string") continue;
      const written = prefix.write(text, used);
      used += written;
      if (written < Buffer.byteLength(text) || used === prefix.length) break;
    }
  }
  if (!used) used = prefix.write(json);
  return prefix.toString("utf8", 0, used);
}

export function toolAnswer(result: Fields, root: string): Fields {
  const json = JSON.stringify(result);
  const bytes = Buffer.byteLength(json);
  if (bytes <= 262144) return result;
  const sha256 = createHash("sha256").update(json).digest("hex");
  let path: string | undefined;
  let reason = "";
  try {
    if (bytes > 67108864) throw new NoRoom();
    path = save(root, json, bytes);
  } catch (error) {
    if (error instanceof NoRoom)
      reason = ` Received ${bytes} bytes. Not enough room in the 64 MiB answer folder.`;
    if (error instanceof UnsafeDeviceAncestor)
      reason = " " + error.description();
    if (error instanceof UnsafeParent)
      reason = " Another account may be able to write to the parent folder.";
  }
  const message =
    "The tool did run. " +
    (path
      ? `On this device, open ${path} under FORGE_DEVICE_ROOT (default ~/.forge) for the full result.`
      : "The rest was not kept." + reason);
  const sample = preview(result, json);
  const text = `${message}\n${bytes} bytes, SHA-256 ${sha256}\n${sample}`;
  return {
    content: [{ type: "text", text }],
    structuredContent: {
      message,
      bytes,
      sha256,
      ...(path ? { path } : {}),
      preview: sample,
    },
    ...(result.isError === true ? { isError: true } : {}),
  };
}
