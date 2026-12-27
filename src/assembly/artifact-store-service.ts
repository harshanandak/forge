import { createHash } from "node:crypto";
import { join } from "node:path";
import { folderArtifactStore } from "../adapters/fs/artifact-fs/index.ts";
import type { ServiceScope } from "../core/runtime/index.ts";
import { refuse } from "../core/trust/index.ts";
import { BlobError } from "../ports/artifact-store.ts";

export const MAX_ARTIFACT_BYTES: number = 32 * 1024 * 1024;

export interface ArtifactLimits {
  readonly expectedDigest: string;
  readonly maxBytes: number;
}
/** Bytes cross the captured VM boundary as base64 text. */
export interface ArtifactStoreService {
  put(
    key: string,
    data: string,
    limits: ArtifactLimits,
  ): Promise<{ digest: string; size: number; created: boolean }>;
  get(
    key: string,
    limits: ArtifactLimits,
  ): Promise<{ size: number; data: string }>;
  stat(key: string): Promise<{ size: number } | undefined>;
  delete(key: string): Promise<boolean>;
}

interface Owner {
  readonly deviceRoot: string;
  readonly namespace: string;
  readonly project: string | undefined;
  readonly cloudBound: boolean;
  readonly platform?: NodeJS.Platform;
}

function enforced(limits: ArtifactLimits, signal: AbortSignal) {
  const { expectedDigest, maxBytes } = limits;
  if (!/^sha256:[a-f0-9]{64}$/.test(expectedDigest))
    refuse("INPUT_INVALID", "Artifact bytes need their expected sha256 digest");
  return {
    expectedDigest,
    maxBytes: Math.min(maxBytes, MAX_ARTIFACT_BYTES),
    signal,
  };
}

function decode(data: string, maxBytes: number): Buffer {
  if (typeof data !== "string")
    refuse("INPUT_INVALID", "Artifact bytes must be base64 text");
  if (data.length > Math.ceil(maxBytes / 3) * 4)
    refuse("LIMIT_EXCEEDED", "Artifact is larger than its size limit");
  const bytes = Buffer.from(data, "base64");
  if (bytes.toString("base64") !== data)
    refuse("INPUT_INVALID", "Artifact bytes must be base64 text");
  return bytes;
}

function translate(error: unknown): never {
  if (!(error instanceof BlobError)) throw error;
  switch (error.code) {
    case "BLOB_MISSING":
      return refuse("NOT_FOUND", "Artifact bytes not found");
    case "BLOB_TOO_LARGE":
      return refuse("LIMIT_EXCEEDED", "Artifact is larger than its size limit");
    case "BLOB_DIGEST_MISMATCH":
      return refuse(
        "VERIFY_FAILED",
        "Artifact bytes do not match their digest",
      );
    default:
      return refuse("UNAVAILABLE", "The artifact store on this device failed");
  }
}

export function createArtifactStoreService(
  scope: ServiceScope,
  owner: Owner,
): ArtifactStoreService {
  const { deviceRoot, namespace, project, platform = process.platform } = owner;
  const open = (access: "read" | "write") => {
    if (scope.signal.aborted)
      refuse("SERVICE_EXPIRED", "Invocation was cancelled");
    if (!scope.effects.includes(`artifact-store:${access}`))
      refuse(
        "EFFECT_UNDECLARED",
        `This artifact store method requires artifact-store:${access}`,
      );
    if (platform === "win32")
      refuse("UNAVAILABLE", "The artifact store does not support Windows yet");
    if (owner.cloudBound)
      refuse(
        "UNAVAILABLE",
        "This project is connected to Forge cloud; the artifact store works only in a local project",
      );
    if (!project)
      refuse("CONTEXT_MISSING", "The artifact store needs a Forge project");
    const folder = createHash("sha256")
      .update(JSON.stringify([namespace, project]))
      .digest("hex");
    return folderArtifactStore(join(deviceRoot, `artifact-store-${folder}`));
  };
  return {
    async put(key, data, limits) {
      const store = open("write");
      const options = enforced(limits, scope.signal);
      const bytes = decode(data, options.maxBytes);
      return await store.put(key, bytes, options).catch(translate);
    },
    async get(key, limits) {
      const store = open("read");
      const { size, body } = await store
        .get(key, enforced(limits, scope.signal))
        .catch(translate);
      return { size, data: Buffer.from(body).toString("base64") };
    },
    async stat(key) {
      const found = await open("read").stat(key).catch(translate);
      return found && { size: found.size };
    },
    async delete(key) {
      return await open("write").delete(key).catch(translate);
    },
  };
}
