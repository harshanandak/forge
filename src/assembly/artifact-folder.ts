import {
  folderArtifactStore,
  type ArtifactFolderGuard,
} from "../adapters/fs/artifact-fs/index.ts";
import { windowsPrivateFiles } from "../adapters/process/windows-acl.ts";
import {
  privateFileGuard,
  type PrivateFileGuard,
} from "../adapters/store-sqlite/private-files.ts";
import type { ArtifactStore } from "../ports/artifact-store.ts";

function windowsArtifactGuard(): ArtifactFolderGuard {
  let native: ReturnType<typeof windowsPrivateFiles> | undefined;
  const guard = (verifyOnly: boolean): PrivateFileGuard =>
    privateFileGuard((native ??= windowsPrivateFiles()), {
      requireOwner: "device",
      verifyOnly,
    });
  return {
    directory: (path, created) => guard(!created).directory(path, created),
    file: (path) => guard(true).file(path),
  };
}

export function privateArtifactStore(folder: string): ArtifactStore {
  return folderArtifactStore(
    folder,
    process.platform,
    process.platform === "win32" ? windowsArtifactGuard() : undefined,
    "device",
  );
}
