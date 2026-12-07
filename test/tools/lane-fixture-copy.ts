import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { windowsPrivateFiles } from "../../src/adapters/process/windows-acl.ts";
import {
  copyPrivateFile,
  securedFileOps,
} from "../../src/adapters/store-sqlite/file-ops.ts";
import { privateFileGuard } from "../../src/adapters/store-sqlite/private-files.ts";

const copiedStores = [
  join("project", ".forge", "state.sqlite"),
  join("project", ".forge", "authority.lock"),
  join("device", "records.sqlite"),
];
const copiedStorePaths = new Set(
  copiedStores.flatMap((file) => [
    file,
    `${file}-journal`,
    `${file}-shm`,
    `${file}-wal`,
  ]),
);
const copySecurity =
  process.platform === "win32"
    ? securedFileOps(privateFileGuard(windowsPrivateFiles()))
    : undefined;

export function emptyLaneFixtureDirectory(root: string) {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
}

export function copyLaneFixtureTree(from: string, to: string) {
  rmSync(to, { recursive: true, force: true });
  cpSync(from, to, {
    recursive: true,
    filter: (source) => !copiedStorePaths.has(relative(from, source)),
  });
  for (const file of copiedStorePaths) {
    const source = join(from, file);
    if (existsSync(source))
      copyPrivateFile(source, join(to, file), copySecurity);
  }
}
