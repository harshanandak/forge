import { Buffer } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  createPrivateDirectory,
  inspect,
  privateNames,
  removeSameEntry,
  writePrivateTextAtomic,
} from "../adapters/fs/durable-io.ts";
import { windowsPrivateFiles } from "../adapters/process/windows-acl.ts";
import {
  privateEntry,
  privateFileGuard,
} from "../adapters/store-sqlite/private-files.ts";
import { prepareWindowsDevicePath } from "../adapters/store-sqlite/windows-device-path.ts";
import { writeToken } from "./private-token.ts";

const pattern =
  /^answer-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.json$/;
function makeRoom(folder: string, bytes: number) {
  const files = privateNames(folder)
    .flatMap((name) => {
      if (!pattern.test(name)) return [];
      const path = join(folder, name);
      const info = inspect(path);
      return info?.isFile() && info.nlink === 1n ? [{ path, info }] : [];
    })
    .sort((a, b) => Number(a.info.mtimeNs - b.info.mtimeNs));
  let total = files.reduce((sum, file) => sum + file.info.size, BigInt(bytes));
  const cutoff = BigInt(Date.now() - 86400000);
  for (const { path, info } of files) {
    if (info.mtimeMs >= cutoff && total <= 67108864n) break;
    if (!removeSameEntry(path, info)) throw new Error("Answer changed");
    total -= info.size;
  }
}

function save(root: string, json: string, bytes: number) {
  const folder = join(root, "tool-answers");
  const guard =
    process.platform === "win32"
      ? privateFileGuard(windowsPrivateFiles(), { requireOwner: true })
      : undefined;
  const held = guard
    ? prepareWindowsDevicePath(folder, guard, false)
    : undefined;
  try {
    const directory = held?.root ?? folder;
    if (guard) guard.directory(directory);
    else {
      if (!inspect(root)) createPrivateDirectory(root);
      const parent = inspect(root);
      if (
        !parent?.isDirectory() ||
        parent.uid !== BigInt(process.geteuid!()) ||
        (parent.mode & 0o022n) !== 0n
      )
        throw new Error("Unsafe device folder");
      if (!privateEntry(directory, true)) createPrivateDirectory(directory);
      if (!privateEntry(directory, true)) throw new Error("Missing folder");
    }
    makeRoom(directory, bytes);
    const path = join(directory, "answer-" + randomUUID() + ".json");
    if (guard) writeToken(directory, path, Buffer.from(json)).release();
    else writePrivateTextAtomic(path, json, undefined, "exclusive");
    return path;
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
      if (
        !item ||
        typeof item !== "object" ||
        !("text" in item) ||
        typeof item.text !== "string"
      )
        continue;
      const written = prefix.write(item.text, used);
      used += written;
      if (written < Buffer.byteLength(item.text) || used === prefix.length)
        break;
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
  try {
    path = save(root, json, bytes);
  } catch {
    path = undefined;
  }
  const message =
    "The tool did run. " +
    (path ? "Full result on this device: " + path : "The rest was not kept.");
  const text = preview(result, json);
  return {
    content: [
      {
        type: "text",
        text:
          message + "\n" + bytes + " bytes, SHA-256 " + sha256 + "\n" + text,
      },
    ],
    structuredContent: {
      message,
      bytes,
      sha256,
      ...(path ? { path } : {}),
      preview: text,
    },
    ...(result.isError === true ? { isError: true } : {}),
  };
}
