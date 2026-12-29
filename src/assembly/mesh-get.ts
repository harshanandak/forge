import { ForgeFailure } from "../contract/failure.ts";
import { resolvePinnedPeer } from "../contract/mesh-config.ts";
import { windowsPrivateFiles } from "../adapters/process/windows-acl.ts";
import { meshPath } from "./mesh-list.ts";
import { posix, win32 } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import * as io from "../adapters/fs/durable-io.ts";
import { refuse } from "../core/trust/index.ts";
import type { DeviceConnection } from "./artifact-transfer/connect.ts";
import { readLiveMeshNodeConfig, retryOpenFile } from "./mesh-config.ts";
import type { MeshAnswer } from "./mesh-exchange.ts";

export const getPrefix = "forge.mesh-get/1 ";
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const messages: Record<string, string> = {
  off: "File sharing is turned off on that device.",
  file: "Not a regular file.",
  changed: "The file changed during the copy. Try again.",
  EBUSY: "File is in use by another program.",
  ENOENT: "File or folder not found.",
  EACCES: "Permission denied.",
  EPERM: "Permission denied.",
  EEXIST: "File exists. Use --replace to replace it.",
  EISDIR: "Target already exists as a folder.",
  ENOSPC: "Disk full.",
  failed: "Could not copy this file.",
};
function message(code: string) {
  return Object.hasOwn(messages, code) ? messages[code]! : messages.failed!;
}
export function answerGet(
  root: string,
  open: typeof io.openSource = io.openSource,
): MeshAnswer["handle"] {
  type Transfer = { source: ReturnType<typeof open>; close(): void };
  const active = new Map<AbortSignal, Transfer>();
  return (request, peer, signal) => {
    function check() {
      signal.throwIfAborted();
      const config = readLiveMeshNodeConfig(root);
      const pinned = resolvePinnedPeer(config, peer.nodeId);
      if (
        !config.files ||
        config.role === "off" ||
        pinned?.role !== peer.role ||
        !pinned.publicKey.equals(peer.publicKey)
      )
        throw Object.assign(new Error(), { code: "off" });
    }
    try {
      check();
      const command = decoder.decode(request.subarray(getPrefix.length));
      const transfer = active.get(signal);
      if (!transfer) {
        const path: unknown = JSON.parse(command);
        if (typeof path !== "string" || !path || path.includes("\0"))
          throw new Error();
        const source = open(meshPath(path));
        function close() {
          active.delete(signal);
          clearInterval(timer);
          signal.removeEventListener("abort", close);
          source.close();
        }
        const timer = setInterval(() => {
          try {
            check();
          } catch {
            close();
          }
        }, 100);
        active.set(signal, { source, close });
        signal.addEventListener("abort", close, { once: true });
        check();
        return Buffer.from("=" + source.name);
      }
      if (command !== "next") throw new Error();
      const data = transfer.source.next();
      check();
      if (data) return Buffer.concat([Buffer.from([0]), data]);
      const end = transfer.source.end();
      transfer.close();
      check();
      return Buffer.from(JSON.stringify(end));
    } catch (error) {
      active.get(signal)?.close();
      return Buffer.from(io.errorCode(error) ?? "failed");
    }
  };
}
function failureMessage(error: unknown) {
  const code = io.errorCode(error);
  if (code || !(error instanceof Error) || error instanceof SyntaxError)
    return message(code ?? "failed");
  return error.message;
}
function protect(temp: string) {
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
): Promise<{ path: string; bytes: number }> {
  const path = String(args.path);
  const replace = args.replace === true;
  const local = args.local as string | undefined;
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    let output: ReturnType<typeof prepare> | undefined;
    let exchanging = false;
    try {
      output = prepare(local, replace, protect, retryOpenFile, warn);
      const target = output;
      const end = await connect(String(args.name), signal, async (channel) => {
        let command = JSON.stringify(path);
        for (;;) {
          exchanging = true;
          const reply = Buffer.from(
            await channel.exchange(Buffer.from(getPrefix + command), signal),
          );
          exchanging = false;
          signal.throwIfAborted();
          try {
            if (command !== "next" && reply[0] === 61) {
              const name = decoder.decode(reply.subarray(1));
              if (![posix.basename(path), win32.basename(path)].includes(name))
                throw new Error(messages.failed);
              target.select(name);
              command = "next";
            } else if (command === "next" && reply[0] === 0 && reply.length > 1)
              target.write(reply.subarray(1));
            else if (command === "next" && reply[0] === 123) {
              const end = JSON.parse(reply.toString()) as io.CopyEnd;
              if (end.state !== "same") throw new Error(messages.changed);
              return end;
            } else throw new Error(message(reply.toString()));
          } catch (error) {
            return failureMessage(error);
          }
        }
      });
      signal.throwIfAborted();
      if (typeof end === "string") throw new Error(end);
      return { path: target.finish(end.bytes, end.digest), bytes: end.bytes };
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ForgeFailure) {
        if (!attempt || error.error.code !== "TRANSPORT_UNREACHABLE")
          throw error;
      } else if (!exchanging) refuse("UNAVAILABLE", failureMessage(error));
      const delay = [1000, 2000, 4000, 8000, 8000][attempt];
      if (!delay) throw error;
      output?.dispose();
      await pause(delay);
    } finally {
      output?.dispose();
    }
  }
}
