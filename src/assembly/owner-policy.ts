import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  inspect as inspectPolicy,
  readPrivateText,
  untrustedFileReason,
} from "../adapters/fs/durable-io.ts";
import { unattendedOps } from "./approval.ts";

async function verifyWindowsPolicy(root: string, path: string) {
  const { windowsPrivateFiles } =
    await import("../adapters/process/windows-acl.ts");
  const { privateFileGuard } =
    await import("../adapters/store-sqlite/private-files.ts");
  const guard = privateFileGuard(windowsPrivateFiles(), {
    requireOwner: "device",
    verifyOnly: true,
  });
  guard.directory(root);
  guard.file(path);
}
export async function ownerPolicy(
  deviceRoot: string,
  verify:
    | ((root: string, path: string) => void | Promise<void>)
    | undefined = process.platform === "win32"
    ? verifyWindowsPolicy
    : undefined,
): Promise<ReturnType<typeof unattendedOps>> {
  const path = join(deviceRoot, "owner.json");
  let reason = untrustedFileReason(path);
  if (verify) {
    try {
      const held = inspectPolicy(path);
      if (!held) return unattendedOps(undefined);
      await verify(deviceRoot, path);
      return unattendedOps(readPrivateText(deviceRoot, path, 65536, held));
    } catch {
      reason = "could not verify private file access";
    }
  }
  if (reason !== undefined)
    return {
      ops: new Set(),
      problem: `owner.json was ignored: ${reason}. Write it again with forge owner policy.`,
    };
  try {
    return unattendedOps(readFileSync(path, "utf8"));
  } catch {
    return unattendedOps(undefined);
  }
}
