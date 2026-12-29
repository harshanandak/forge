import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import * as io from "../adapters/fs/durable-io.ts";
import { refuse } from "../core/trust/index.ts";
import { ForgeFailure } from "../contract/failure.ts";
import { resolvePinnedPeer } from "../contract/mesh-config.ts";
import type { DeviceConnection } from "./artifact-transfer/connect.ts";
import { readLiveMeshNodeConfig, retryOpenFile } from "./mesh-config.ts";
import type { MeshAnswer } from "./mesh-exchange.ts";
import { message, protect } from "./mesh-get.ts";
import { meshPath } from "./mesh-list.ts";

export const putPrefix = "forge.mesh-put/1 ";
const packet = (header: object, data: Buffer = Buffer.alloc(0)) =>
  Buffer.concat([Buffer.from(putPrefix + JSON.stringify(header) + "\n"), data]);
type Upload = {
  output: ReturnType<typeof io.destination>;
  bytes: number;
  target: string;
  warnings: string[];
  discard(): void;
};
export function answerPut(
  root: string,
  prepare: typeof io.destination = io.destination,
): {
  handle: MeshAnswer["handle"];
  close(): void;
} {
  const active = new Map<AbortSignal, Upload>();
  const handle: MeshAnswer["handle"] = (request, peer, signal) => {
    const check = () => checkSharing(root, peer, signal);
    const upload = active.get(signal);
    try {
      check();
      const input = Buffer.from(request);
      const split = input.indexOf(10);
      if (split < 0) throw new Error();
      const { path, replace, offset, digest } = JSON.parse(
        input.toString("utf8", putPrefix.length, split),
      ) as Record<string, unknown>;
      const data = input.subarray(split + 1);
      if (!upload) {
        if (data.length) return Buffer.from("EINVAL");
        const target = writePath(path, replace === true);
        const warnings: string[] = [];
        const output = prepare(
          target,
          replace === true,
          protect,
          retryOpenFile,
          (warning) => warnings.push(warning),
        );
        function discard() {
          active.delete(signal);
          signal.removeEventListener("abort", discard);
          output.dispose();
        }
        active.set(signal, { output, target, warnings, bytes: 0, discard });
        signal.addEventListener("abort", discard, { once: true });
        output.select("");
        check();
      } else {
        if (offset !== upload.bytes) throw new Error();
        if (typeof digest === "string") {
          if (data.length || !upload.output.verify(upload.bytes, digest)) {
            upload.discard();
            return Buffer.from("digest");
          }
          try {
            upload.output.finish(check);
            upload.discard();
          } catch (error) {
            if (!upload.output.published()) throw error;
            upload.warnings.push("File saved. Cleanup failed.");
            active.delete(signal);
          }
          if (upload.warnings.length)
            return Buffer.from(
              JSON.stringify({
                path: upload.target,
                warning: upload.warnings.join(" "),
              }),
            );
        } else {
          upload.output.write(data);
          upload.bytes += data.length;
        }
      }
      return Buffer.from("ok");
    } catch (error) {
      active.get(signal)?.discard();
      if (error instanceof Error) {
        if (error.message === io.diskProtection) return Buffer.from("disk");
        if (error.message === io.privateAccess) return Buffer.from("private");
      }
      return Buffer.from(io.errorCode(error) ?? "failed");
    }
  };
  return {
    handle,
    close() {
      for (const upload of active.values()) upload.discard();
    },
  };
}

export async function putFile(
  connect: DeviceConnection,
  signal: AbortSignal,
  args: Record<string, unknown>,
  pause: (ms: number) => Promise<void> = (ms) =>
    sleep(ms, undefined, { signal }),
): Promise<{ bytes: number; path?: string; warning?: string }> {
  let snapshot: string | undefined;
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    let final = false;
    let bytes = 0;
    let failure;
    try {
      failure = await connect(String(args.name), signal, async (channel) => {
        const hash = createHash("sha256");
        async function send(request: Buffer) {
          signal.throwIfAborted();
          const reply = await channel.exchange(request, signal);
          return Buffer.from(reply).toString();
        }
        const ready = await send(
          packet({ path: args.remote, replace: args.replace }),
        );
        if (ready !== "ok") return ready;
        for (;;) {
          signal.throwIfAborted();
          const piece = await io
            .readPiece(String(args.local), bytes, 128 * 1024)
            .catch((error: unknown) =>
              Buffer.from(io.errorCode(error) ?? "failed"),
            );
          const split = piece.indexOf(10);
          if (split < 0) return piece.toString();
          const { id, modified, size, end } = JSON.parse(
            piece.toString("utf8", 0, split),
          ) as {
            id: string;
            modified: string;
            size: number;
            end: number;
          };
          const stamp = JSON.stringify([id, modified, size]);
          snapshot ??= stamp;
          const data = piece.subarray(split + 1);
          if (
            snapshot !== stamp ||
            size !== end ||
            (!data.length && bytes !== size)
          )
            return "changed";
          final = bytes === size;
          const reply = await send(
            final
              ? packet({ offset: bytes, digest: hash.digest("hex") })
              : packet({ offset: bytes }, data),
          );
          if (reply !== "ok") return reply;
          if (final) return undefined;
          hash.update(data);
          bytes += data.length;
        }
      });
    } catch (error) {
      const delay = [1000, 2000, 4000, 8000, 8000][attempt];
      if (
        !delay ||
        signal.aborted ||
        final ||
        (error instanceof ForgeFailure &&
          !["TRANSPORT_UNREACHABLE", "UNAVAILABLE"].includes(error.error.code))
      )
        throw error;
      await pause(delay);
      continue;
    }
    if (final && failure?.startsWith("{")) {
      const { path, warning } = JSON.parse(failure) as Record<string, unknown>;
      if (typeof path === "string" && typeof warning === "string")
        return { bytes, path, warning };
    }
    if (failure !== undefined) refuse("UNAVAILABLE", message(failure));
    return { bytes };
  }
}
export function checkSharing(
  root: string,
  peer: Parameters<MeshAnswer["handle"]>[1],
  signal: AbortSignal,
): void {
  signal.throwIfAborted();
  const config = readLiveMeshNodeConfig(root);
  const pinned = resolvePinnedPeer(config, peer.nodeId);
  if (
    !config.files ||
    config.role === "off" ||
    pinned?.role !== peer.role ||
    !pinned.publicKey.equals(peer.publicKey)
  )
    throw Object.assign(new Error("off"), { code: "off" });
}

export function writePath(path: unknown, replace: boolean): string {
  const windows = process.platform === "win32";
  if (
    typeof path !== "string" ||
    !path ||
    path.includes("\0") ||
    (windows && /^[a-z]:(?![\\/]|$)/i.test(path))
  )
    throw Object.assign(new Error(), { code: "EINVAL" });
  if (path.endsWith("/") || (windows && path.endsWith("\\")))
    throw Object.assign(new Error(), { code: "EISDIR" });
  return io.uploadTarget(meshPath(path), replace);
}
