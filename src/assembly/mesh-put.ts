import { createHash, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import * as io from "../adapters/fs/durable-io.ts";
import { refuse } from "../core/trust/index.ts";
import { ForgeFailure } from "../contract/failure.ts";
import type { DeviceConnection } from "./artifact-transfer/connect.ts";
import { readLiveMeshNodeConfig, retryOpenFile } from "./mesh-config.ts";
import type { MeshAnswer } from "./mesh-exchange.ts";
import { message, protect } from "./mesh-get.ts";
import { meshPath } from "./mesh-list.ts";

export const putPrefix = "forge.mesh-put/1 ";
const packet = (header: object, data = Buffer.alloc(0)) =>
  Buffer.concat([Buffer.from(putPrefix + JSON.stringify(header) + "\n"), data]);
type Upload = {
  output: ReturnType<typeof io.destination>;
  bytes: number;
  timer: ReturnType<typeof setTimeout>;
};
export function answerPut(root: string) {
  const active = new Map<string, Upload>();
  function discard(key: string) {
    const upload = active.get(key);
    if (!upload) return;
    active.delete(key);
    clearTimeout(upload.timer);
    upload.output.dispose();
  }
  const handle: MeshAnswer["handle"] = (request, peer) => {
    let key = "";
    try {
      const input = Buffer.from(request);
      const split = input.indexOf(10);
      if (split < 0) return Buffer.from("failed");
      const { id, path, replace, offset, digest, cancel } = JSON.parse(
        input.toString("utf8", putPrefix.length, split),
      ) as Record<string, unknown>;
      if (typeof id !== "string") return Buffer.from("failed");
      key = JSON.stringify([peer.nodeId, id]);
      if (cancel === true || !readLiveMeshNodeConfig(root).files) {
        discard(key);
        return Buffer.from("off");
      }
      const data = input.subarray(split + 1);
      let upload = active.get(key);
      if (!upload) {
        if (
          offset !== 0 ||
          typeof path !== "string" ||
          !path ||
          path.includes("\0") ||
          /[\/]$/.test(path) ||
          (process.platform === "win32" && path.endsWith("\\"))
        )
          return Buffer.from("EINVAL");
        const target = io.uploadTarget(meshPath(path), replace === true);
        const output = io.destination(target, "", replace === true, protect);
        const timer = setTimeout(() => {
          try {
            discard(key);
          } catch {
            return;
          }
        }, 60000);
        timer.unref();
        upload = { output, bytes: 0, timer };
        active.set(key, upload);
      }
      upload.timer.refresh();
      if (offset !== upload.bytes) {
        if (
          typeof offset === "number" &&
          data.length &&
          offset + data.length === upload.bytes
        )
          return Buffer.from("ok");
        discard(key);
        return Buffer.from("failed");
      }
      upload.output.write(data);
      upload.bytes += data.length;
      if (typeof digest === "string") {
        const valid = upload.output.verify(upload.bytes, digest);
        if (valid) retryOpenFile(() => upload.output.finish());
        discard(key);
        if (!valid) return Buffer.from("digest");
      }
      return Buffer.from("ok");
    } catch (error) {
      discard(key);
      return Buffer.from(io.errorCode(error) ?? "failed");
    }
  };
  return {
    handle,
    close() {
      for (const key of active.keys()) discard(key);
    },
  };
}

export async function putFile(
  connect: DeviceConnection,
  signal: AbortSignal,
  args: Record<string, unknown>,
  pause = (ms: number) => sleep(ms, undefined, { signal }),
) {
  const id = randomUUID();
  const name = String(args.name);
  const hash = createHash("sha256");
  let bytes = 0,
    retries = 0;
  let snapshot: string | undefined;
  let pending: Buffer | undefined;
  let count = 0;
  let final = false;
  async function next() {
    const piece = await io.readPiece(String(args.local), bytes, 128 * 1024);
    const split = piece.indexOf(10);
    if (split < 0) return piece.toString();
    const {
      id: identity,
      modified,
      size,
      end,
    } = JSON.parse(piece.toString("utf8", 0, split)) as {
      id: string;
      modified: string;
      size: number;
      end: number;
    };
    const stamp = JSON.stringify([identity, modified, size]);
    snapshot ??= stamp;
    const data = piece.subarray(split + 1);
    count = data.length;
    if (snapshot !== stamp || size !== end || (!count && bytes !== size))
      return "changed";
    final = bytes === size;
    if (!final) hash.update(data);
    pending = packet(
      {
        id,
        offset: bytes,
        ...(!bytes && { path: args.remote, replace: args.replace }),
        ...(final && { digest: hash.digest("hex") }),
      },
      data,
    );
    return undefined;
  }
  for (;;) {
    signal.throwIfAborted();
    let failure;
    try {
      failure = await connect(name, signal, async (channel) => {
        for (;;) {
          if (!pending) {
            const code = await next().catch(
              (error: unknown) => io.errorCode(error) ?? "failed",
            );
            if (code) {
              if (bytes)
                await channel
                  .exchange(packet({ id, cancel: true }), signal)
                  .catch(() => undefined);
              return code;
            }
          }
          const reply = Buffer.from(
            await channel.exchange(pending!, signal),
          ).toString();
          if (reply !== "ok") return reply;
          bytes += count;
          pending = undefined;
          retries = 0;
          if (final) return undefined;
        }
      });
    } catch (error) {
      const delay = [1000, 2000, 4000, 8000, 8000][retries++];
      if (
        !delay ||
        signal.aborted ||
        final ||
        !pending ||
        (error instanceof ForgeFailure &&
          !["TRANSPORT_UNREACHABLE", "UNAVAILABLE"].includes(error.error.code))
      )
        throw error;
      await pause(delay);
      continue;
    }
    if (failure !== undefined) refuse("UNAVAILABLE", message(failure));
    return { bytes };
  }
}
