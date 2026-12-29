import { ForgeFailure } from "../contract/failure.ts";
import { resolvePinnedPeer } from "../contract/mesh-config.ts";
import { windowsPrivateFiles } from "../adapters/process/windows-acl.ts";
import { meshPath } from "./mesh-list.ts";
import { posix, win32, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import * as io from "../adapters/fs/durable-io.ts";
import { refuse } from "../core/trust/index.ts";
import type { DeviceConnection } from "./artifact-transfer/connect.ts";
import { readLiveMeshNodeConfig, retryOpenFile } from "./mesh-config.ts";
import type { MeshAnswer } from "./mesh-exchange.ts";

export const getPrefix = "forge.mesh-get/1 ";
export const putPrefix = "forge.mesh-put/1 ";
export const putLimit: number = 256 * 1024 - putPrefix.length - 1;
const delays = [1000, 2000, 4000, 8000, 8000];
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
  links:
    "This disk cannot protect an existing file. Use --replace to copy anyway.",
  acl: "Cannot make a private file. Choose a disk that supports Windows access lists.",
  digest: "Copy verification failed.",
  failed: "Could not copy this file.",
};
function message(code: string) {
  return Object.hasOwn(messages, code) ? messages[code]! : messages.failed!;
}
export function answerGet(
  root: string,
  open: typeof io.openSource = io.openSource,
  prepare: typeof io.destination = io.destination,
): MeshAnswer["handle"] {
  const active = new Map<
    AbortSignal,
    {
      source: ReturnType<typeof open> | undefined;
      output: ReturnType<typeof io.destination> | undefined;
      warnings: string[];
      close(): void;
    }
  >();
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
      const put = Buffer.from(request.subarray(0, putPrefix.length)).equals(
        Buffer.from(putPrefix),
      );
      const body = request.subarray(put ? putPrefix.length : getPrefix.length);
      const transfer = active.get(signal);
      if (!transfer) {
        const input: unknown = JSON.parse(decoder.decode(body));
        const options = put
          ? (input as { path: unknown; replace: boolean })
          : undefined;
        const path = put ? options?.path : input;
        if (
          typeof path !== "string" ||
          !path ||
          path.includes("\0") ||
          (put && typeof options?.replace !== "boolean")
        )
          throw new Error();
        const warnings: string[] = [];
        const source = put ? undefined : open(meshPath(path));
        const output = options
          ? receive(path, options.replace, warnings, prepare)
          : undefined;
        function close() {
          active.delete(signal);
          clearInterval(timer);
          signal.removeEventListener("abort", close);
          source?.close();
          output?.dispose();
        }
        const timer = setInterval(() => {
          try {
            check();
          } catch {
            close();
          }
        }, 100);
        active.set(signal, { source, output, warnings, close });
        signal.addEventListener("abort", close, { once: true });
        check();
        output?.select("");
        return Buffer.from(source ? "=" + source.name : "ok");
      }
      if (put && transfer.output) {
        if (body[0] === 0 && body.length > 1 && body.length <= putLimit + 1) {
          transfer.output.write(Buffer.from(body.subarray(1)));
          check();
          return Buffer.from("ok");
        }
        const end = JSON.parse(decoder.decode(body)) as io.CopyEnd;
        if (end.state !== "same")
          throw Object.assign(new Error(), { code: "changed" });
        const path = transfer.output.finish(end.bytes, end.digest, check);
        transfer.close();
        return Buffer.from(
          JSON.stringify({
            path,
            bytes: end.bytes,
            warning: transfer.warnings.join(" ") || undefined,
          }),
        );
      }
      if (put || !transfer.source || decoder.decode(body) !== "next")
        throw new Error();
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
function retryDelay(error: unknown, attempt: number, exchanging: boolean) {
  if (error instanceof ForgeFailure) {
    if (!attempt || error.error.code !== "TRANSPORT_UNREACHABLE") throw error;
  } else if (!exchanging) refuse("UNAVAILABLE", failureMessage(error));
  const delay = delays[attempt];
  if (!delay) throw error;
  return delay;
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
      const delay = retryDelay(error, attempt, exchanging);
      output?.dispose();
      await pause(delay);
    } finally {
      output?.dispose();
    }
  }
}

function receive(
  remote: string,
  replace: boolean,
  warnings: string[],
  prepare: typeof io.destination,
) {
  const path = meshPath(remote);
  if (process.platform === "win32" && !io.windowsFilePath(path))
    throw Object.assign(new Error(), { code: "file" });
  const entry = io.inspect(path);
  if (entry && !entry.isFile())
    throw Object.assign(new Error(), {
      code: entry.isDirectory() ? "EISDIR" : "file",
    });
  if (/[\\/]$/.test(remote)) throw io.copyError("ENOENT");
  if (entry && !replace) throw io.copyError("EEXIST");
  return prepare(path, replace, protect, retryOpenFile, (warning) =>
    warnings.push(warning),
  );
}

type Saved = { path: string; bytes: number; warning?: string };
export async function putFile(
  connect: DeviceConnection,
  signal: AbortSignal,
  args: Record<string, unknown>,
  pause: (ms: number) => Promise<void> = (ms) =>
    sleep(ms, undefined, { signal }),
): Promise<Saved> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    let bytes = 0,
      exchanging = false,
      final = false;
    let source: ReturnType<typeof io.openSource> | undefined;
    try {
      source = io.openSource(resolve(String(args.local)));
      const file = source;
      const result = await connect(
        String(args.name),
        signal,
        async (channel) => {
          const prefix = Buffer.from(putPrefix);
          let request = Buffer.from(
            putPrefix +
              JSON.stringify({
                path: args.remote,
                replace: args.replace === true,
              }),
          );
          for (;;) {
            signal.throwIfAborted();
            exchanging = true;
            const reply = Buffer.from(
              await channel.exchange(request, signal),
            ).toString();
            signal.throwIfAborted();
            exchanging = false;
            if (final && reply.startsWith("{")) {
              const saved = JSON.parse(reply) as Saved;
              if (typeof saved.path !== "string" || saved.bytes !== bytes)
                throw new Error(messages.failed);
              return saved;
            }
            if (final || reply !== "ok") return message(reply);
            try {
              const data = file.next(putLimit);
              if (data)
                request = Buffer.concat([prefix, Buffer.from([0]), data]);
              else {
                const end = file.end();
                bytes = end.bytes;
                final = true;
                request = Buffer.from(putPrefix + JSON.stringify(end));
              }
            } catch (error) {
              return failureMessage(error);
            }
          }
        },
      );
      signal.throwIfAborted();
      if (typeof result === "string") throw new Error(result);
      return result;
    } catch (error) {
      if (final && exchanging)
        refuse(
          "UNAVAILABLE",
          "The file may already be saved. Check the destination before trying again.",
        );
      signal.throwIfAborted();
      const delay = retryDelay(error, attempt, exchanging);
      source?.close();
      source = undefined;
      await pause(delay);
    } finally {
      source?.close();
    }
  }
}
