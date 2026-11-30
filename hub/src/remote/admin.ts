import { randomBytes } from "node:crypto";
import { lstatSync, type BigIntStats } from "node:fs";
import { lstat, realpath, unlink, type FileHandle } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { hasSecretPattern } from "../contract/errors.ts";
import * as ids from "../contract/ids.ts";
import type { AdminDeps } from "../contract/runtime.ts";
import { sameObject } from "../core/protect.ts";
import { hashSecret } from "./auth.ts";

export function flags<T extends string>(
  ...names: T[]
): Record<T, { type: "string" }> {
  return Object.fromEntries(
    names.map((name) => [name, { type: "string" }]),
  ) as Record<T, { type: "string" }>;
}

interface PrivatePaths {
  protectDirectoryChain(path: string): boolean;
  createPrivateDirectory(path: string): Promise<boolean>;
  createPrivateFile(path: string): Promise<FileHandle | null>;
  removeFile?: typeof unlink;
}

function refuse(reason: string, status = 1) {
  process.stderr.write(reason + "\n");
  return status;
}
export const usage = (): number =>
  refuse("usage: forge-hub token|host create|revoke, inbox, send", 2);

async function exists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return false;
    throw error;
  }
}

async function inWorktree(dir: string) {
  for (let current = dir; ; current = dirname(current)) {
    if (await exists(join(current, ".git"))) return true;
    if (dirname(current) === current) return false;
  }
}

type Create = { person: string; label: string; output: string };
async function credential(
  token: boolean,
  values: Create,
  deps: AdminDeps,
  paths?: PrivatePaths,
) {
  const { person, label, output } = values;
  const path = resolve(output);
  if (hasSecretPattern(output) || hasSecretPattern(path))
    return refuse("OUTPUT_UNSAFE");
  const parent = dirname(path);
  let remove = false;
  let identity: BigIntStats | undefined;
  let failure: string;
  try {
    if ((await exists(path)) || (await inWorktree(parent)))
      return refuse("OUTPUT_UNSAFE");
    paths ??= await import("../core/index.ts");
    if (
      !(await exists(parent)) &&
      (!paths.protectDirectoryChain(dirname(parent)) ||
        !(await paths.createPrivateDirectory(parent)))
    )
      return refuse("OUTPUT_PARENT_UNSAFE");
    if (
      !paths.protectDirectoryChain(parent) ||
      !deps.protectPath(parent, "dir") ||
      relative(parent, await realpath(parent))
    )
      return refuse("OUTPUT_PARENT_UNSAFE");
    const handle = await paths.createPrivateFile(path);
    if (!handle) return refuse("OUTPUT_UNSAFE");
    remove = true;
    let hash: string;
    try {
      identity = await handle.stat({ bigint: true });
      const prefix = token ? ids.TOKEN_PREFIX : ids.HOST_KEY_PREFIX;
      const secret = prefix + randomBytes(32).toString("base64url");
      await handle.writeFile((token ? "FORGE_HUB_TOKEN=" : "") + secret + "\n");
      hash = hashSecret(secret);
    } finally {
      await handle.close();
    }
    const { core } = deps;
    const id = token
      ? core.createToken(person, label, hash)?.tokenId
      : core.createHostKey(person, label, hash)?.hostInstanceId;
    if (id) {
      remove = false;
      process.stdout.write(id + " " + path + "\n");
      return 0;
    }
    failure = "PERSON_UNKNOWN";
  } catch {
    failure = "CREDENTIAL_UNAVAILABLE";
  }
  if (remove) {
    try {
      if (!identity || !sameObject(identity, lstatSync(path, { bigint: true })))
        return refuse("CREDENTIAL_ROLLBACK_FAILED");
      await (paths?.removeFile ?? unlink)(path);
    } catch {
      return refuse("CREDENTIAL_ROLLBACK_FAILED");
    }
  }
  return refuse(failure);
}

export async function adminWith(
  argv: readonly string[],
  deps: AdminDeps,
  paths?: PrivatePaths,
) {
  const [kind, action, ...args] = argv;
  try {
    if (kind !== "token" && kind !== "host") return usage();
    const create = action === "create";
    if (!create && action !== "revoke") return usage();
    const token = kind === "token";
    const block = token ? "mcp" : "hooks";
    if (create && !deps.config[block].enabled)
      return refuse("BLOCK_DISABLED: " + block);
    if (create) {
      const { values } = parseArgs({
        args,
        options: flags("person", "label", "output", "config"),
      });
      const { person, label, output } = values;
      if (!person || !label || !output) return usage();
      return await credential(token, { person, label, output }, deps, paths);
    }
    const { positionals } = parseArgs({
      args,
      options: flags("config"),
      allowPositionals: true,
    });
    const [id] = positionals;
    const prefix = token ? ids.ID_PREFIX.token : ids.ID_PREFIX.hostInstance;
    if (
      positionals.length !== 1 ||
      !id?.startsWith(prefix + "_") ||
      !ids.ID_PATTERN.test(id)
    )
      return usage();
    const { core } = deps;
    const revoked = token ? core.revokeToken(id) : core.revokeHostKey(id);
    process.stdout.write(revoked ? "revoked\n" : "not found\n");
    return revoked ? 0 : 1;
  } catch {
    return usage();
  }
}
