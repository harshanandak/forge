import {
  lstatSync,
  openSync,
  constants,
  closeSync,
  fstatSync,
  readSync,
} from "node:fs";
import { join } from "node:path";
import { ensurePrivateDirectory } from "../adapters/store-sqlite/file-ops.ts";
import { sameFile, writePrivateTextAtomic } from "../adapters/fs/durable-io.ts";
import {
  defaultMeshNodeConfig,
  type MeshNodeConfig,
  invalidMeshConfig,
  validateMeshNodeConfig,
} from "../contract/mesh-config.ts";

const limit = 65536;
const file = "mesh-node.json";
function inspect(path: string) {
  const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (entry && (!entry.isFile() || entry.size > BigInt(limit)))
    invalidMeshConfig();
  return entry;
}
export function readMeshNodeConfig(deviceRoot: string): MeshNodeConfig {
  const path = join(deviceRoot, file);
  const entry = inspect(path);
  if (!entry) return defaultMeshNodeConfig();
  const fd = openSync(
    path,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  );
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!sameFile(entry, opened) || !opened.isFile()) invalidMeshConfig();
    const bytes = Buffer.alloc(limit + 1);
    let size = 0;
    while (size <= limit) {
      const n = readSync(fd, bytes, size, bytes.length - size, null);
      if (!n) break;
      size += n;
    }
    if (size > limit) invalidMeshConfig();
    return validateMeshNodeConfig(
      JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          bytes.subarray(0, size),
        ),
      ),
    );
  } catch {
    return invalidMeshConfig();
  } finally {
    closeSync(fd);
  }
}
export function writeMeshNodeConfig(deviceRoot: string, raw: unknown): void {
  const text = JSON.stringify(validateMeshNodeConfig(raw));
  if (Buffer.byteLength(text) > limit) invalidMeshConfig();
  ensurePrivateDirectory(deviceRoot);
  const path = join(deviceRoot, file);
  inspect(path);
  writePrivateTextAtomic(path, text);
}
