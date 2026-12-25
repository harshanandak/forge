import { windowsPrivateFiles } from "../adapters/process/windows-acl.ts";
import {
  privateFileGuard,
  type PrivateFileGuard,
} from "../adapters/store-sqlite/private-files.ts";

let security: PrivateFileGuard | undefined;
export const defaultGuard: PrivateFileGuard = {
  directory(path, created) {
    security ??= privateFileGuard(windowsPrivateFiles(), {
      protectDirectories: false,
    });
    security.directory(path, created);
  },
  file(path) {
    security ??= privateFileGuard(windowsPrivateFiles(), {
      protectDirectories: false,
    });
    security.file(path);
  },
};
