import { lstatSync } from "node:fs";
import { join } from "node:path";
import { ensurePrivateDirectory } from "../adapters/store-sqlite/file-ops.ts";
import {
  readPrivateKeyText,
  writePrivateTextAtomic,
} from "../adapters/fs/durable-io.ts";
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
  try {
    if (!inspect(path)) return defaultMeshNodeConfig();
    const result = readPrivateKeyText(deviceRoot, path, limit, true);
    if (result.kind !== "ok") return invalidMeshConfig();
    return validateMeshNodeConfig(JSON.parse(result.text));
  } catch {
    return invalidMeshConfig();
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
