import { lstatSync, statfsSync, type BigIntStats } from "node:fs";
import { dirname, resolve } from "node:path";
import { ForgeFailure } from "../../contract/failure.ts";

const linuxFilesystem = {
  ext: 0xef53,
  xfs: 0x58465342,
  btrfs: 0x9123683e,
  tmpfs: 0x01021994,
};
const localPosixAclFilesystems = new Set(Object.values(linuxFilesystem));

interface PrivateParent {
  readonly path: string;
  readonly info: BigIntStats;
}

function conflict(): ForgeFailure {
  return new ForgeFailure(
    {
      code: "ACCOUNT_INTEGRITY",
      message: "Private file namespace operation refused",
      retry: "never",
    },
    "private-create-conflict",
  );
}

export function admitPrivateParent(
  parent: string,
  statfs: (path: string) => { type: number } = statfsSync,
): PrivateParent {
  const uid = process.geteuid?.();
  if (process.platform !== "linux" || uid === undefined)
    throw new ForgeFailure(
      {
        code: "UNAVAILABLE",
        message: "Exclusive private creation requires Linux",
        retry: "never",
      },
      "private-create-unsupported",
    );
  if (parent.split("/").includes("..")) throw conflict();
  const path = resolve(parent);
  const chain = [path];
  for (let child = path; dirname(child) !== child;) {
    child = dirname(child);
    chain.push(child);
  }
  const owner = BigInt(uid);
  const trustedCurrentUidAndRoot = new Set([owner, 0n]);
  try {
    for (const directory of chain.reverse()) {
      const info = lstatSync(directory, { bigint: true });
      if (
        !info.isDirectory() ||
        !trustedCurrentUidAndRoot.has(info.uid) ||
        ((info.mode & 0o022n) !== 0n && (info.mode & 0o1000n) === 0n) ||
        !localPosixAclFilesystems.has(statfs(directory).type >>> 0)
      )
        throw conflict();
      if (
        directory === path &&
        info.uid === owner &&
        (info.mode & 0o7777n) === 0o700n
      )
        return { path, info };
    }
  } catch {
    throw conflict();
  }
  throw conflict();
}
