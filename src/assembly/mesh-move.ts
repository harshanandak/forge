import { createHash, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import * as io from "../adapters/fs/durable-io.ts";
import { refuse } from "../core/trust/index.ts";
import type { DeviceConnection } from "./artifact-transfer/connect.ts";
import { retryOpenFile } from "./mesh-config.ts";
import type { MeshAnswer } from "./mesh-exchange.ts";
import { message, protect } from "./mesh-get.ts";
import { meshPath } from "./mesh-list.ts";
import { checkSharing, writePath } from "./mesh-put.ts";

export const movePrefix = "forge.mesh-move/1 ";
const unknown =
  "Outcome unknown. Check both folders with forge mesh list before retrying.";
function fileError(code: string): never {
  throw Object.assign(new Error(), { code });
}
export function answerMove(
  root: string,
  ops: {
    prepare: typeof io.destination;
    remove: typeof io.removeDurable;
    link: typeof io.publishExclusive;
  } = {
    prepare: io.destination,
    remove: io.removeDurable,
    link: io.publishExclusive,
  },
): MeshAnswer["handle"] {
  return async (request, peer, signal) => {
    const check = () => checkSharing(root, peer, signal);
    let outcome = "";
    const warnings: string[] = [];
    const warn = () =>
      warnings.push("A power cut could still lose the destination.");
    try {
      check();
      const args = JSON.parse(
        new TextDecoder("utf8", { fatal: true }).decode(
          request.subarray(movePrefix.length),
        ),
      ) as Record<string, unknown>;
      const move = args.move === true,
        replace = args.replace === true;
      const source = writePath(args.from, true);
      if (move && source !== meshPath(String(args.from))) fileError("link");
      const target = writePath(args.to, true);
      const file = io.openRegular(source);
      try {
        const { info } = file;
        const bytes = Number(info.size);
        function unchanged() {
          check();
          const now = io.inspect(source);
          if (
            !now?.isFile() ||
            !io.sameFile(info, now) ||
            now.size !== info.size ||
            now.mtimeNs !== info.mtimeNs
          )
            fileError("changed");
        }
        function ready() {
          unchanged();
          if (io.inspect(target)) {
            const other = io.openRegular(target);
            try {
              if (io.sameFile(info, other.info)) fileError("same");
              if (!replace) fileError("EEXIST");
            } finally {
              other.close();
            }
          }
        }
        ready();
        let linked = false;
        let published = info;
        if (move) {
          const temp = join(dirname(target), "." + randomUUID() + ".tmp");
          try {
            ops.link(source, temp);
            try {
              ready();
              const entry = io.inspect(temp);
              if (!entry || !io.sameFile(entry, info)) fileError("changed");

              if (replace) io.replaceDurable(temp, target, warn);
              else ops.link(temp, target, warn);
              outcome = "both";
              linked = true;
            } finally {
              if (!linked || !replace) io.removeSameEntry(temp, info);
            }
          } catch (error) {
            if (
              outcome ||
              !/^(EXDEV|EPERM|ENOTSUP|EOPNOTSUPP|ENOSYS|EINVAL|EMLINK|EACCES)$/.test(
                io.errorCode(error) ?? "",
              )
            )
              throw error;
          }
        }
        if (!linked) {
          const output = ops.prepare(
            target,
            replace,
            protect,
            retryOpenFile,
            (warning) => warnings.push(warning),
          );
          try {
            output.select("");
            const hash = createHash("sha256");
            const buffer = Buffer.alloc(128 * 1024);
            for (let offset = 0; offset < bytes;) {
              unchanged();
              const data = file.read(buffer);
              if (!data.length) fileError("changed");
              hash.update(data);
              output.write(data);
              offset += data.length;
              await yieldTurn();
            }
            unchanged();
            if (!output.verify(bytes, hash.digest("hex"), check))
              fileError("digest");
            published = output.identity();
            output.finish(ready);
          } finally {
            if (output.published()) outcome = move ? "both" : "saved";
            output.dispose();
          }
        }
        if (move) {
          outcome = "both";
          const saved = io.inspect(target);
          if (
            !saved ||
            !io.sameFile(published, saved) ||
            saved.size !== published.size ||
            saved.mtimeNs !== published.mtimeNs
          )
            fileError("changed");
          unchanged();
          ops.remove(source, () =>
            warnings.push("A power cut could restore the source."),
          );
          outcome = "removed";
        }
        if (warnings.length)
          return Buffer.from(
            JSON.stringify({
              bytes,
              path: target,
              warning: (move ? "Source removed. " : "") + warnings.join(" "),
            }),
          );
        return Buffer.from("ok " + bytes);
      } finally {
        file.close();
      }
    } catch (error) {
      const code = io.errorCode(error);
      if (outcome) return Buffer.from([outcome, ...warnings].join(" "));
      if (error instanceof Error && error.message === io.diskProtection)
        return Buffer.from("disk");
      if (error instanceof Error && error.message === io.privateAccess)
        return Buffer.from("private");
      return Buffer.from(code || "failed");
    }
  };
}
export async function moveFile(
  connect: DeviceConnection,
  signal: AbortSignal,
  args: Record<string, unknown>,
  move: boolean,
): Promise<{ bytes: number; path?: string; warning?: string }> {
  let sent = false;
  let reply;
  try {
    reply = await connect(String(args.name), signal, async (channel) => {
      const packet = Buffer.from(
        movePrefix + JSON.stringify({ ...args, move }),
      );
      sent = true;
      return Buffer.from(await channel.exchange(packet, signal)).toString();
    });
  } catch {
    return refuse(
      "UNAVAILABLE",
      sent ? unknown : "Not done. Could not connect to that device.",
    );
  }
  if (/^ok \d+$/.test(reply)) return { bytes: Number(reply.slice(3)) };
  if (reply === "unknown" || !reply) return refuse("UNAVAILABLE", unknown);
  if (reply.startsWith("{")) {
    const { bytes, path, warning } = JSON.parse(reply) as Record<
      string,
      unknown
    >;
    if (
      typeof bytes === "number" &&
      typeof path === "string" &&
      typeof warning === "string"
    )
      return { bytes, path, warning };
  }
  if (/^(saved|removed|both)\b/.test(reply))
    return refuse(
      "UNAVAILABLE",
      "Destination published. " +
        (reply.startsWith("both")
          ? "Source removal unconfirmed. Check both files before retrying. "
          : reply.startsWith("removed")
            ? "Source removed. Cleanup failed. "
            : "Cleanup failed. ") +
        reply.slice(reply.indexOf(" ") + 1 || reply.length),
    );
  const reason =
    reply === "same"
      ? "Both paths name the same file."
      : reply === "link"
        ? "Cannot move a symbolic link. Give the original file."
        : reply === "EISDIR"
          ? "Give the full file name, including the folder."
          : message(reply);
  return refuse("UNAVAILABLE", "Not done. " + reason);
}
