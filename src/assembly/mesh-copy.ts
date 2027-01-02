import { errorCode } from "../adapters/fs/durable-io.ts";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { resolve, sep } from "node:path";
import { resolvePinnedPeer } from "../contract/mesh-config.ts";
import { refuse } from "../core/trust/index.ts";
import type { DeviceConnection } from "./artifact-transfer/connect.ts";
import { readLiveMeshNodeConfig } from "./mesh-config.ts";
import type { MeshAnswer } from "./mesh-exchange.ts";
import { meshFiles } from "./mesh-file-access.ts";
import { meshPath } from "./mesh-list.ts";

export const copyPrefix = "forge.mesh-copy/1 ";
type Reply = Record<string, unknown> & { data: Buffer };
const limit = 960 * 1024;
const digest = (data: Buffer) =>
  createHash("sha256").update(data).digest("hex");
const pack = (head: object, data: Buffer = Buffer.alloc(0)) =>
  Buffer.concat([Buffer.from(JSON.stringify(head) + "\n"), data]);
const decoder = new TextDecoder("utf-8", { fatal: true });
function unpack(raw: Uint8Array) {
  const buf = Buffer.from(raw);
  const end = buf.indexOf(10);
  const header = end < 0 ? buf : buf.subarray(0, end);
  const head = JSON.parse(decoder.decode(header)) as object;
  return { ...head, data: buf.subarray(header.length + 1) } as Reply;
}
function valid({ data, size, hash }: Reply) {
  return data.length <= limit && size === data.length && hash === digest(data);
}
export function answerCopy(
  root: string,
  enabled: boolean | "local",
  open: ReturnType<typeof meshFiles> = meshFiles(root, enabled),
): MeshAnswer["handle"] {
  return async (raw, peer, signal) => {
    try {
      if (enabled !== "local" && !readLiveMeshNodeConfig(root).files)
        return pack({ error: "off" });
      if (!enabled) return pack({ error: "disabled" });
      const files = open(peer, signal);
      const req = unpack(raw.subarray(copyPrefix.length));
      const { op, path, data } = req;
      if (op !== "put" && data.length) return pack({ error: "denied" });
      if (op === "hello") return pack({ ok: true });
      if (typeof path === "string" && path && !path.includes("\0")) {
        const slash = path.indexOf("/");
        if (
          process.platform === "win32" &&
          slash >= 0 &&
          path.slice(slash).includes("\\")
        )
          return pack({ error: "denied" });
        if (path.split(/[\\/]/).includes(".."))
          return pack({ error: "denied" });
        const target = meshPath(path);
        if (!target.startsWith(homedir() + sep))
          return pack({ error: "denied" });
        if (op === "probe" || op === "mkdir") {
          const ok = await files.probe(target, op === "mkdir");
          return pack(ok ? { ok } : { error: "exists" });
        }
        if (op === "stat" || op === "get") {
          let version = "";
          const observe = (id: string) => {
            version = id;
          };
          const size = await files.describe(target, observe);
          if (Array.isArray(size)) return pack({ names: size });
          if (size > limit) return pack({ error: "large" });
          if (op === "stat") return pack({ size, version });
          const bytes = await files.read(target, size, observe);
          if (bytes.length !== size) return pack({ error: "changed" });
          return pack({ size, version, hash: digest(bytes) }, bytes);
        }
        if (op === "put" && valid(req)) {
          await files.create(target, [data], data.length, digest(data));
          return pack({ ok: true });
        }
      }
    } catch (error) {
      const code = errorCode(error);
      if (code === "autorun")
        return pack({ error: "policy", reason: "autorun" });
      if (code && errors.has(code)) return pack({ error: code });
    }
    return pack({ error: "denied" });
  };
}
const listen = "Run forge mesh listen --copy there.";
const errors = new Map([
  ["off", "Sharing off. Enable mesh files and restart with --copy."],
  ["disabled", "Copy permission is missing. " + listen],
  ["exists", "Target already exists."],
  ["large", "File exceeds 960 KiB."],
  ["special", "Link or special file."],
  ["permission", "Permission denied."],
  ["policy", "File access refused."],
  ["published", "Target written. Check it before retrying."],
  ["failed", "File operation failed."],
  ["changed", "Source changed while copying."],
  ["no-space", "Not enough space."],
  ["cancelled", "File operation cancelled."],
  ["missing", "Source not found."],
  ["writable-parent", "Folder writable by others. Run chmod go-w."],
  ["too-many", "Folder exceeds 256 entries."],
  ["copy-pending", "Copy already in progress in this folder."],
  ["denied", "File access refused."],
]);
export async function copyFiles(
  root: string,
  from: string,
  to: string,
  parent: AbortSignal,
  connect: DeviceConnection,
): Promise<{ files: number; bytes: number; from: string; to: string }> {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(300000)]);
  const config = readLiveMeshNodeConfig(root);
  function device(path: string) {
    const i = path.indexOf(":");
    const name = path.slice(0, i);
    if (i < 1 || !resolvePinnedPeer(config, name)) return "";
    if (/^[a-z]$/i.test(name))
      refuse("INPUT_INVALID", "Ambiguous device name. Use ./ or a full path.");
    return name;
  }
  const src = device(from),
    dst = device(to);
  if (!!src === !!dst)
    refuse("INPUT_INVALID", "Give exactly one paired device.");
  const key = resolvePinnedPeer(config, src || dst)!;
  const local = answerCopy(root, "local");
  const arrived: string[] = [];
  let reason = (src || dst) + " unreachable. " + listen;
  let pending = false,
    started = false,
    bytes = 0,
    entry = "";
  function fail(message: string): never {
    reason = message;
    throw new Error(message);
  }
  try {
    return await connect(src || dst, signal, async (channel) => {
      async function call(id: string, op: string, path: string, data?: Buffer) {
        const meta = data && { size: data.length, hash: digest(data) };
        const head = { op, path, ...meta };
        const msg = Buffer.concat([Buffer.from(copyPrefix), pack(head, data)]);
        signal.throwIfAborted();
        pending = !!id && (op === "put" || op === "mkdir");
        const raw = id
          ? channel.exchange(msg, signal)
          : local(msg, key, signal);
        const reply = unpack(await raw);
        if (reply.refused) fail("Update Forge on " + id + ".");
        if (typeof reply.error === "string" && errors.has(reply.error)) {
          pending = false;
          const autorun =
            reply.error === "policy" && reply.reason === "autorun";
          const message =
            reply.error === "missing" && op !== "stat" && op !== "get"
              ? "Target parent folder does not exist."
              : autorun
                ? "Cannot create a file or folder the system or shell runs automatically." +
                  (entry ? "" : " Path: " + JSON.stringify(path))
                : errors.get(reply.error);
          fail((id || "here") + ": " + message);
        }
        if (
          op !== "stat" &&
          op !== "get" &&
          (reply.ok !== true || reply.data.length)
        )
          fail("Invalid copy reply.");
        pending = false;
        return reply;
      }
      await call(src || dst, "hello", "");
      reason = "Copy interrupted.";
      const path = (arg: string, id: string) =>
        id ? arg.slice(id.length + 1) : resolve(arg);
      const source = path(from, src),
        target = path(to, dst);
      await call(dst, "probe", target);
      const tree = new Map<string, Reply | undefined>();
      const contents = new Map<string, Buffer>();
      async function scan(rel: string) {
        entry = rel;
        const result = await call(src, "stat", source + rel);
        if (Array.isArray(result.names)) {
          if (result.data.length || "hash" in result || "size" in result)
            fail("Invalid folder reply.");
          if (tree.size + result.names.length > 256)
            fail("Folder exceeds 256 entries.");
          tree.set(rel, undefined);
          for (const name of result.names as unknown[]) {
            if (
              typeof name !== "string" ||
              /^(?:\.{0,2})$|[\\/:\0]/.test(name) ||
              !name.isWellFormed()
            )
              fail("Invalid entry name.");
            const child = rel + "/" + name;
            if (child.length > 32767) fail("Entry path too long.");
            if (tree.has(child)) fail("Duplicate entry.");
            if (tree.size > 256) fail("Folder exceeds 256 entries.");
            await scan(child);
          }
        } else {
          const n = result.size;
          if (
            typeof n !== "number" ||
            !Number.isSafeInteger(n) ||
            n < 0 ||
            n > limit ||
            result.data.length ||
            "hash" in result
          )
            fail("Invalid file size or SHA-256.");
          bytes += n;
          if (bytes > 16 * 1024 * 1024) fail("Folder exceeds 16 MiB.");
          tree.set(rel, result);
        }
      }
      await scan("");
      for (const [rel, stat] of tree) {
        if (!stat) continue;
        entry = rel;
        const file = await call(src, "get", source + rel);
        if (
          !valid(file) ||
          file.size !== stat.size ||
          file.version !== stat.version
        )
          fail("Source changed or invalid SHA-256.");
        contents.set(rel, file.data);
      }
      for (const rel of tree.keys()) {
        const data = contents.get(rel);
        entry = rel;
        if (dst) {
          const pin = resolvePinnedPeer(readLiveMeshNodeConfig(root), dst);
          if (!pin?.publicKey.equals(key.publicKey) || pin.role !== key.role)
            fail("Pairing ended.");
        }
        await call(dst, data ? "put" : "mkdir", target + rel, data);
        started = true;
        if (data) arrived.push(rel.slice(1));
      }
      return { files: arrived.length, bytes, from, to };
    });
  } catch {
    const partial = started
      ? " Target incomplete. Files received: " + JSON.stringify(arrived)
      : "";
    const where = entry ? " Entry: " + JSON.stringify(entry.slice(1)) : "";
    if (pending) reason = "Result unknown. Check the target on " + dst + ".";
    const code = pending ? "RESULT_UNKNOWN" : "UNAVAILABLE";
    refuse(code, reason + where + partial);
  }
}
