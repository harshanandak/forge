import { entryIdentity, sameFile } from "../adapters/fs/durable-io.ts";
import { windowsPrivateFiles } from "../adapters/process/windows-acl.ts";
import { privateFileGuard } from "../adapters/store-sqlite/private-files.ts";

export function verifyWindowsDaemonKey(
  deviceRoot: string,
  keyPath: string,
  opened: NonNullable<ReturnType<typeof entryIdentity>>,
): void {
  const guard = privateFileGuard(windowsPrivateFiles(), {
    requireOwner: "device",
    verifyOnly: true,
  });
  guard.directory(deviceRoot);
  const before = entryIdentity(keyPath);
  guard.file(keyPath);
  const after = entryIdentity(keyPath);
  if (
    before === undefined ||
    after === undefined ||
    !sameFile(before, opened) ||
    !sameFile(after, opened) ||
    after.nlink !== 1n
  )
    throw new Error("Daemon key changed while verified");
}
