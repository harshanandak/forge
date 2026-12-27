import { parseJsonWithUniqueNames } from "./json-unique-names.ts";
import type { Metrics } from "./mesh-telemetry.ts";

export const meshStatusBytes = 1024;
export const meshStatusRequest = "forge.mesh-status/1";
export const refusals = [
  "invalid_request",
  "unknown_kind",
  "unknown_version",
  "load_unavailable",
] as const;
export type MeshRefusal = (typeof refusals)[number];
export interface MeshStatus {
  readonly forge: {
    readonly version: string;
    readonly commit: string | null;
    readonly modified: boolean;
  };
  readonly load: Metrics;
}

function record(value: unknown, keys?: readonly string[]) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const own = Object.keys(value);
  if (
    keys &&
    (own.length !== keys.length || own.some((key) => !keys.includes(key)))
  )
    return;
  return value as Record<string, unknown>;
}
function decode(bytes: Uint8Array): unknown {
  if (bytes.byteLength > meshStatusBytes) return;
  try {
    return parseJsonWithUniqueNames(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
  } catch {
    return;
  }
}
const encode = (value: object) => Buffer.from(JSON.stringify(value));
const whole = (value: unknown, max = Number.MAX_SAFE_INTEGER) =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  value <= max;

export const encodeStatusRequest = (): Uint8Array =>
  Buffer.from(`${meshStatusRequest} `);
export const isStatusRequest = (bytes: Uint8Array): boolean =>
  Buffer.compare(bytes, encodeStatusRequest()) === 0;
export const encodeRefusal = (refused: MeshRefusal): Uint8Array =>
  encode({ refused });
export const encodeStatus = ({ forge, load }: MeshStatus): Uint8Array =>
  encode({
    schema: meshStatusRequest,
    forge: {
      version: forge.version,
      commit: forge.commit,
      modified: forge.modified,
    },
    load: {
      cpuPressurePct: load.cpuPressurePct,
      freeMemoryMb: load.freeMemoryMb,
      freeDiskMb: load.freeDiskMb,
    },
  });
export function decodeStatus(
  bytes: Uint8Array,
): MeshStatus | MeshRefusal | undefined {
  const raw = decode(bytes);
  const refused = record(raw, ["refused"])?.refused;
  if (refused !== undefined) return refusals.find((known) => known === refused);
  const answer = record(raw, ["schema", "forge", "load"]);
  const forge = record(answer?.forge, ["version", "commit", "modified"]);
  const load = record(answer?.load, [
    "cpuPressurePct",
    "freeMemoryMb",
    "freeDiskMb",
  ]);
  if (
    answer?.schema !== meshStatusRequest ||
    !forge ||
    !load ||
    typeof forge.version !== "string" ||
    !/^\d{1,9}\.\d{1,9}\.\d{1,9}(?:[-+][0-9A-Za-z.+-]{1,64})?$/.test(
      forge.version,
    ) ||
    (forge.commit !== null &&
      (typeof forge.commit !== "string" ||
        !/^[a-f0-9]{40}$/.test(forge.commit))) ||
    typeof forge.modified !== "boolean" ||
    !whole(load.cpuPressurePct, 100) ||
    !whole(load.freeMemoryMb) ||
    !whole(load.freeDiskMb)
  )
    return;
  return { forge, load } as unknown as MeshStatus;
}
