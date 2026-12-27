import { createHash } from "node:crypto";
import { join } from "node:path";
import { setImmediate as turn } from "node:timers/promises";
import {
  MAX_PROJECT_FILE_BYTES,
  openProjectFileBytes,
  type ProjectFileBytes,
} from "../adapters/fs/clone-files.ts";
import { classify } from "../core/classify/classify.ts";
import type { ServiceScope } from "../core/runtime/index.ts";
import { refuse } from "../core/trust/index.ts";
import { BlobError } from "../ports/artifact-store.ts";
import type { OwnedHandle } from "../ports/lifetime.ts";
import { privateArtifactStore } from "./artifact-folder.ts";
import { scanLong } from "./mirror-filter-repeats.ts";
import type { FilesService } from "./providers.ts";

export const MAX_ARTIFACT_BYTES: number = MAX_PROJECT_FILE_BYTES;

export interface ArtifactLimits {
  readonly maxBytes: number;
}
export interface ArtifactReadLimits extends ArtifactLimits {
  readonly expectedDigest: string;
}
export interface StoredArtifact {
  readonly digest: string;
  readonly size: number;
  readonly created: boolean;
  readonly scanned: boolean;
  readonly personalData: boolean;
}
export interface ArtifactStoreService {
  putFile(
    key: string,
    path: string,
    limits: ArtifactLimits,
  ): Promise<StoredArtifact>;
  getFile(
    key: string,
    path: string,
    limits: ArtifactReadLimits,
  ): Promise<{ size: number }>;
  stat(key: string): Promise<{ size: number } | undefined>;
  delete(key: string): Promise<boolean>;
}

interface Owner {
  readonly deviceRoot: string;
  readonly namespace: string;
  readonly project: string | undefined;
  readonly checkSource?: (
    write: boolean,
    project: string,
  ) => Promise<(() => void) | undefined>;
  openFiles(): Promise<OwnedHandle<Pick<FilesService, "roots">>>;
}

const capped = (limits: ArtifactLimits) =>
  Math.min(limits.maxBytes, MAX_ARTIFACT_BYTES);

function utf8Text(bytes: Uint8Array): string | undefined {
  if (bytes.includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function classified(text: string) {
  try {
    return classify(text);
  } catch {
    return refuse(
      "UNAVAILABLE",
      "This file could not be checked for secrets, so it was not stored",
    );
  }
}

async function refuseSecrets(bytes: Uint8Array, checkActive: () => void) {
  const text = utf8Text(bytes);
  if (text === undefined) return { scanned: false, personalData: false };
  let personalData = false;
  const windows: string[] = [];
  scanLong(text, (window) => windows.push(window));
  for (const window of windows) {
    checkActive();
    const { label, hasNonPiiFinding } = classified(window);
    if (label === "secret-denied") {
      if (hasNonPiiFinding)
        refuse(
          "SECRET_FOUND",
          "This file looks like it contains a secret, so it was not stored",
        );
      personalData = true;
    }
    await turn();
  }
  checkActive();
  return { scanned: true, personalData };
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
  const { deviceRoot, namespace, project } = owner;
  const checkActive = () => {
    if (scope.signal.aborted)
      refuse("SERVICE_EXPIRED", "Invocation was cancelled");
    if ((scope.deadlineNow ?? Date.now)() >= scope.deadline)
      refuse("INVOCATION_TIMEOUT", "Invocation deadline exceeded");
  };
  const open = async (access: "read" | "write") => {
    checkActive();
    if (!scope.effects.includes(`artifact-store:${access}`))
      refuse(
        "EFFECT_UNDECLARED",
        `This artifact store method requires artifact-store:${access}`,
      );
    if (!project)
      refuse("CONTEXT_MISSING", "The artifact store needs a Forge project");
    const afterRead = await owner.checkSource?.(access === "write", project);
    if (owner.checkSource) checkActive();
    const folder = createHash("sha256")
      .update(JSON.stringify([namespace, project]))
      .digest("hex");
    const path = join(deviceRoot, `artifact-store-${folder}`);
    return { store: privateArtifactStore(path), afterRead };
  };
  const withFiles = async <T>(
    use: (files: ProjectFileBytes) => T | Promise<T>,
  ): Promise<T> => {
    const lease = await owner.openFiles();
    try {
      const { project: root, git, common } = lease.value.roots;
      const files = openProjectFileBytes(
        {
          projectRoot: root,
          gitDirectory: git,
          commonDirectory: common,
          read: scope.effects.includes("files:read"),
          write: scope.effects.includes("files:write"),
          signal: scope.signal,
          get deadline() {
            return scope.deadline;
          },
          ...(scope.deadlineNow && { deadlineNow: scope.deadlineNow }),
        },
        [deviceRoot],
      );
      return await use(files);
    } catch (error) {
      checkActive();
      return translate(error);
    } finally {
      await lease.close();
    }
  };
  return {
    async putFile(key, path, limits) {
      const { store } = await open("write");
      return await withFiles(async (files) => {
        const maxBytes = capped(limits);
        const bytes = files.read(path, maxBytes);
        if (!bytes) refuse("NOT_FOUND", "Project file not found");
        const checked = await refuseSecrets(bytes, checkActive);
        const expectedDigest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
        const { signal } = scope;
        const options = {
          expectedDigest,
          maxBytes,
          signal,
          beforePublish: checkActive,
        };
        return { ...(await store.put(key, bytes, options)), ...checked };
      });
    },
    async getFile(key, path, limits) {
      const { store, afterRead } = await open("read");
      const { expectedDigest } = limits;
      if (!/^sha256:[a-f0-9]{64}$/.test(expectedDigest))
        refuse("INPUT_INVALID", "An artifact copy needs its sha256 digest");
      return await withFiles(async (files) => {
        const { signal } = scope;
        const options = { expectedDigest, maxBytes: capped(limits), signal };
        const { size, body } = await store.get(key, options);
        afterRead?.();
        files.create(path, body);
        return { size };
      });
    },
    async stat(key) {
      const { store, afterRead } = await open("read");
      const found = await store.stat(key).catch(translate);
      afterRead?.();
      return found && { size: found.size };
    },
    async delete(key) {
      const { store } = await open("write");
      try {
        return await store.delete(key, checkActive);
      } catch (error) {
        checkActive();
        return translate(error);
      }
    },
  };
}
