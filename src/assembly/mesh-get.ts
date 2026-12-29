import { createHash } from "node:crypto";
import { windowsPrivateFiles } from "../adapters/process/windows-acl.ts";
import { meshPath } from "./mesh-list.ts";
import { posix, win32 } from "node:path";
import { ForgeFailure } from "../contract/failure.ts";
import { setTimeout as sleep } from "node:timers/promises";
import * as io from "../adapters/fs/durable-io.ts";
import { refuse } from "../core/trust/index.ts";
import type { DeviceConnection } from "./artifact-transfer/connect.ts";
import { MESSAGE_BYTES } from "./artifact-transfer/format.ts";
import { readLiveMeshNodeConfig, retryOpenFile } from "./mesh-config.ts";
import type { MeshAnswer } from "./mesh-exchange.ts";

export const getPrefix = "forge.mesh-get/1 ";
const decoder = new TextDecoder("utf-8", { fatal: true });
const length = MESSAGE_BYTES - 8192;
const messages = {
  off: "File sharing is turned off on that device.",
  file: "Not a regular file.",
  changed: "The file changed during the copy. Try again.",
  ENOENT: "File or folder not found.",
  EACCES: "Permission denied.",
  EPERM: "Permission denied.",
  EEXIST: "File exists. Use --replace to replace it.",
  EBUSY: "File in use.",
  ENOTDIR: "Not a folder.",
  EROFS: "Permission denied.",
  EINVAL: "Name not allowed.",
  ENAMETOOLONG: "Name not allowed.",
  disk: io.diskProtection,
  private: io.privateAccess,
  digest: "File verification failed.",
  EISDIR: "Target already exists as a folder.",
  ENOSPC: "Disk full.",
  failed: "Could not copy this file.",
};
export function message(code: string): string {
  return Object.hasOwn(messages, code)
    ? messages[code as keyof typeof messages]
    : messages.failed;
}
export function answerGet(root: string): MeshAnswer["handle"] {
  return async (request) => {
    if (!readLiveMeshNodeConfig(root).files) return Buffer.from("off");
    try {
      const { path, offset } = JSON.parse(
        decoder.decode(request.subarray(getPrefix.length)),
      ) as Record<string, unknown>;
      if (
        typeof path !== "string" ||
        path.includes("\0") ||
        typeof offset !== "number" ||
        !Number.isSafeInteger(offset) ||
        offset < 0
      )
        return Buffer.from("failed");
      const piece = await io.readPiece(meshPath(path), offset, length);
      return readLiveMeshNodeConfig(root).files ? piece : Buffer.from("off");
    } catch (error) {
      return Buffer.from(io.errorCode(error) ?? "failed");
    }
  };
}
type Info = Record<"name" | "id" | "modified", string> &
  Record<"size" | "end", number>;
function failureMessage(error: unknown) {
  return error instanceof Error &&
    !io.errorCode(error) &&
    !(error instanceof SyntaxError)
    ? error.message
    : message(io.errorCode(error) ?? "failed");
}
export function protect(temp: string): void {
  const acl = windowsPrivateFiles();
  acl.protect(temp, `D:P(A;;FA;;;${acl.sid})`);
}
export async function getFile(
  connect: DeviceConnection,
  signal: AbortSignal,
  args: Record<string, unknown>,
  pause: (ms: number) => Promise<void> = (ms) =>
    sleep(ms, undefined, { signal }),
  warn: (message: string) => void = () => {},
  prepare: typeof io.destination = io.destination,
): Promise<{ path: string; bytes: number; grew: boolean }> {
  const path = String(args.path);
  const local = args.local as string | undefined;
  const network = ["TRANSPORT_UNREACHABLE", "UNAVAILABLE"];
  let output: ReturnType<typeof io.destination>;
  const copied = createHash("sha256");
  let verification: ReturnType<typeof createHash> | undefined;
  try {
    output = prepare(
      local,
      args.replace === true,
      protect,
      retryOpenFile,
      warn,
    );
  } catch (error) {
    refuse("UNAVAILABLE", failureMessage(error));
  }
  let last: Info | undefined;
  let bytes = 0,
    limit = 0,
    retries = 0;
  function append(reply: Buffer) {
    const newline = reply.indexOf(10);
    if (newline < 0) throw new Error(message(reply.toString()));
    const info = JSON.parse(reply.toString("utf8", 0, newline)) as Info;
    if (
      typeof info.name !== "string" ||
      ![posix.basename(path), win32.basename(path)].includes(info.name) ||
      typeof info.id !== "string" ||
      typeof info.modified !== "string" ||
      !Number.isSafeInteger(info.size) ||
      info.size < 0 ||
      !Number.isSafeInteger(info.end) ||
      info.end < info.size
    )
      throw new Error(messages.failed);
    if (
      last &&
      (info.id !== last.id ||
        info.size < last.end ||
        (info.end === last.end && info.modified !== last.modified))
    )
      throw new Error(messages.changed);
    if (!last) {
      limit = info.size;
      output.select(info.name);
    }
    const data = reply.subarray(newline + 1, newline + 1 + limit - bytes);
    if (!data.length && bytes < limit) throw new Error(messages.changed);
    if (verification) verification.update(data);
    else {
      copied.update(data);
      output.write(data);
    }
    bytes += data.length;
    if (bytes === limit && info.end > limit) {
      if (!verification) {
        verification = createHash("sha256");
        bytes = 0;
      } else if (!copied.digest().equals(verification.digest()))
        throw new Error(messages.changed);
    }
    last = info;
    retries = 0;
  }
  try {
    for (;;) {
      signal.throwIfAborted();
      let failure;
      try {
        failure = await connect(String(args.name), signal, async (channel) => {
          do {
            signal.throwIfAborted();
            const request = Buffer.from(
              getPrefix + JSON.stringify({ path, offset: bytes }),
            );
            const reply = await channel.exchange(request, signal);
            try {
              signal.throwIfAborted();
              append(Buffer.from(reply));
            } catch (error) {
              return failureMessage(error);
            }
          } while (bytes < limit);
          return undefined;
        });
      } catch (error) {
        const delay = [1000, 2000, 4000, 8000, 8000][retries++];
        if (
          (!bytes && !verification) ||
          !delay ||
          signal.aborted ||
          io.errorCode(error) ||
          (error instanceof ForgeFailure && !network.includes(error.error.code))
        )
          throw error;
        await pause(delay);
        continue;
      }
      if (failure !== undefined) refuse("UNAVAILABLE", failure);
      break;
    }
    signal.throwIfAborted();
    try {
      return { path: output.finish(), bytes, grew: last!.end > limit };
    } catch (error) {
      refuse("UNAVAILABLE", failureMessage(error));
    }
  } finally {
    output.dispose();
  }
}
