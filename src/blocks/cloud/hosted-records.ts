import {
  canonicalJson,
  digestValue,
  isObject,
} from "../../core/config/pointer.ts";
export interface BlockOperation {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly readOnly: boolean;
}

export interface BlockManifest {
  readonly id: string;
  readonly version: string;
  readonly operations: readonly BlockOperation[];
  readonly digest: string;
}

export interface BlockValue extends BlockManifest {
  readonly registeredAt: string;
  readonly updatedAt: string;
}

export type BlockWrite = { readonly key: string; readonly value: BlockValue };

export type BlockSlot = BlockValue;

const BLOCK_ID = /^[a-z0-9][a-z0-9.-]*(?:\/[a-z0-9][a-z0-9.-]*)?$/;
const VERSION =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-z-][0-9a-z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-z-][0-9a-z-]*))*)?$/;
const OPERATION = /^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)?$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

export const blockIdValid = (value: unknown): value is string =>
  typeof value === "string" &&
  [...value].length >= 1 &&
  [...value].length <= 128 &&
  BLOCK_ID.test(value);

export const blockVersionValid = (value: unknown): value is string =>
  typeof value === "string" && [...value].length <= 64 && VERSION.test(value);

export const blockSlotKey = (id: string, version: string): string =>
  `block:${id}@${version}`;

const nat = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const text = (value: unknown, min: number, max: number): value is string =>
  typeof value === "string" &&
  [...value].length >= min &&
  [...value].length <= max;

const stamp = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= 40 &&
  !Number.isNaN(Date.parse(value));

function operationsOf(value: unknown): BlockOperation[] | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > 64)
    return undefined;
  const out: BlockOperation[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!isObject(item)) return undefined;
    if (
      Object.keys(item).some(
        (key) =>
          !["name", "description", "inputSchema", "readOnly"].includes(key),
      )
    )
      return undefined;
    if (!text(item.name, 1, 128) || !OPERATION.test(item.name))
      return undefined;
    if (!text(item.description, 1, 500)) return undefined;
    if (!isObject(item.inputSchema) || item.inputSchema.type !== "object")
      return undefined;
    if (
      item.inputSchema.required !== undefined &&
      (!Array.isArray(item.inputSchema.required) ||
        !item.inputSchema.required.every((key) => typeof key === "string"))
    )
      return undefined;
    if (
      item.inputSchema.properties !== undefined &&
      !isObject(item.inputSchema.properties)
    )
      return undefined;
    if (Buffer.byteLength(canonicalJson(item.inputSchema)) > 8192)
      return undefined;
    if (item.readOnly !== undefined && typeof item.readOnly !== "boolean")
      return undefined;
    if (seen.has(item.name)) return undefined;
    seen.add(item.name);
    out.push({
      name: item.name,
      description: item.description,
      inputSchema: item.inputSchema,
      readOnly: item.readOnly === true,
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function computeBlockDigest(manifest: {
  readonly id: string;
  readonly version: string;
  readonly operations: readonly BlockOperation[];
}): string {
  return digestValue({
    id: manifest.id,
    version: manifest.version,
    operations: manifest.operations,
  });
}

export function validateBlockManifest(
  input: unknown,
): BlockManifest | undefined {
  if (!isObject(input)) return undefined;
  if (
    Object.keys(input).some(
      (key) => !["id", "version", "digest", "operations"].includes(key),
    )
  )
    return undefined;
  if (!blockIdValid(input.id) || !blockVersionValid(input.version))
    return undefined;
  const operations = operationsOf(input.operations);
  if (operations === undefined) return undefined;
  const digest = computeBlockDigest({
    id: input.id,
    version: input.version,
    operations,
  });
  if (input.digest !== undefined && input.digest !== digest) return undefined;
  return { id: input.id, version: input.version, operations, digest };
}

export function blockResult(
  value: BlockValue,
  status: "registered" | "exists",
): {
  id: string;
  version: string;
  digest: string;
  status: "registered" | "exists";
  operationCount: number;
  registeredAt: string;
  updatedAt: string;
} {
  return {
    id: value.id,
    version: value.version,
    digest: value.digest,
    status,
    operationCount: value.operations.length,
    registeredAt: value.registeredAt,
    updatedAt: value.updatedAt,
  };
}

export function blockEffect(
  manifest: BlockManifest,
  time: number,
): {
  events: (Omit<BlockValue, "digest" | "updatedAt"> & { key: string })[];
  writes: BlockWrite[];
  result: ReturnType<typeof blockResult>;
} {
  const at = new Date(time).toJSON();
  const event = {
    key: blockSlotKey(manifest.id, manifest.version),
    id: manifest.id,
    version: manifest.version,
    digest: manifest.digest,
    operations: manifest.operations,
    registeredAt: at,
  };
  const value: BlockValue = {
    id: manifest.id,
    version: manifest.version,
    digest: manifest.digest,
    operations: manifest.operations,
    registeredAt: at,
    updatedAt: at,
  };
  return {
    events: [event],
    writes: [{ key: event.key, value }] satisfies BlockWrite[],
    result: blockResult(value, "registered"),
  };
}

export function blockEvent(
  event: Record<string, unknown>,
):
  | { readonly manifest: BlockManifest; readonly registeredAt: string }
  | undefined {
  if (typeof event.key !== "string") return undefined;
  const match = /^block:([^@]+)@([^@]+)$/.exec(event.key);
  if (match === null) return undefined;
  if (event.id !== match[1] || event.version !== match[2]) return undefined;
  if (
    Object.keys(event).some(
      (key) =>
        ![
          "key",
          "id",
          "version",
          "digest",
          "operations",
          "registeredAt",
        ].includes(key),
    ) ||
    !stamp(event.registeredAt)
  )
    return undefined;
  const manifest = validateBlockManifest({
    id: event.id,
    version: event.version,
    digest: event.digest,
    operations: event.operations,
  });
  return manifest === undefined
    ? undefined
    : { manifest, registeredAt: event.registeredAt };
}

export function blockSlotValid(key: string, value: unknown): boolean {
  const match = /^block:([^@]+)@([^@]+)$/.exec(key);
  if (match === null || !isObject(value)) return false;
  if (value.id !== match[1] || value.version !== match[2]) return false;
  if (
    Object.keys(value).some(
      (field) =>
        ![
          "id",
          "version",
          "digest",
          "operations",
          "registeredAt",
          "updatedAt",
        ].includes(field),
    ) ||
    !stamp(value.registeredAt) ||
    !stamp(value.updatedAt)
  )
    return false;
  const manifest = validateBlockManifest({
    id: value.id,
    version: value.version,
    digest: value.digest,
    operations: value.operations,
  });
  return manifest !== undefined && manifest.digest === value.digest;
}

export function blockOutcomeValid(result: unknown): boolean {
  if (!isObject(result)) return false;
  return (
    blockIdValid(result.id) &&
    blockVersionValid(result.version) &&
    typeof result.digest === "string" &&
    DIGEST.test(result.digest) &&
    (result.status === "registered" || result.status === "exists") &&
    nat(result.operationCount) &&
    result.operationCount >= 1 &&
    result.operationCount <= 64 &&
    stamp(result.registeredAt) &&
    stamp(result.updatedAt) &&
    Object.keys(result).every((key) =>
      [
        "id",
        "version",
        "digest",
        "status",
        "operationCount",
        "registeredAt",
        "updatedAt",
      ].includes(key),
    )
  );
}

export function compareVersions(a: string, b: string): number {
  const parts = (version: string) => {
    const cut = version.indexOf("-");
    const core = cut === -1 ? version : version.slice(0, cut);
    const prerelease = cut === -1 ? undefined : version.slice(cut + 1);
    return {
      core: core.split(".").map((part) => BigInt(part)),
      prerelease: prerelease === undefined ? undefined : prerelease.split("."),
    };
  };
  const left = parts(a);
  const right = parts(b);
  for (let i = 0; i < 3; i++) {
    const x = left.core[i] ?? 0n;
    const y = right.core[i] ?? 0n;
    if (x !== y) return x < y ? -1 : 1;
  }
  if (left.prerelease === undefined && right.prerelease === undefined) return 0;
  if (left.prerelease === undefined) return 1;
  if (right.prerelease === undefined) return -1;
  const length = Math.max(left.prerelease.length, right.prerelease.length);
  for (let i = 0; i < length; i++) {
    const x = left.prerelease[i];
    const y = right.prerelease[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) return BigInt(x) < BigInt(y) ? -1 : 1;
    if (xn) return -1;
    if (yn) return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}
