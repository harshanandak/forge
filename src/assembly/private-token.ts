import { isAbsolute, sep } from "node:path";
import { createPrivateExclusive } from "../adapters/fs/durable-io.ts";
import { windowsPrivateFiles } from "../adapters/process/windows-acl.ts";
import { privateFileGuard } from "../adapters/store-sqlite/private-files.ts";
import { prepareWindowsDevicePath } from "../adapters/store-sqlite/windows-device-path.ts";
import { refuse } from "../core/trust/index.ts";
export function writeToken(
  root: string,
  out: string,
  bytes: Uint8Array,
): ReturnType<typeof createPrivateExclusive> {
  const path = isAbsolute(out) ? out : root + sep + out;
  if (out.split(process.platform === "win32" ? /[\\/]/ : "/").includes(".."))
    refuse("INPUT_INVALID", "Token paths cannot contain '..'.");
  if (process.platform !== "win32") return createPrivateExclusive(path, bytes);
  if (!/^[a-z]:[\\/][^:]*$/i.test(path))
    refuse("INPUT_INVALID", "The token path must be on a local drive.");
  const security = privateFileGuard(windowsPrivateFiles(), {
    requireOwner: true,
    protectDirectories: false,
  });
  return createPrivateExclusive(path, bytes, {
    holdPrivateParent(parent) {
      const held = prepareWindowsDevicePath(parent, security, true);
      try {
        if (held.missing) refuse("INPUT_INVALID", "Output dir missing.");
        security.directory(held.root);
        return { path: held.root, close: () => held.close() };
      } catch (error) {
        held.close();
        throw error;
      }
    },
    secureDirectory: (path) => security.directory(path, true),
    verifyFile: (path) => security.file(path),
  });
}
