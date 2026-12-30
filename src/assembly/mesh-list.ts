import { errorCode, canonicalPath } from "../adapters/fs/durable-io.ts";
import { homedir } from "node:os";
import { filePolicy, withFolder } from "./mesh-file-access.ts";
import { join, resolve, sep } from "node:path";
import { folderPage } from "../adapters/fs/durable-io.ts";
import { readLiveMeshNodeConfig } from "./mesh-config.ts";
import type { MeshAnswer, MeshExchangeChannel } from "./mesh-exchange.ts";

export const listPrefix = "forge.mesh-list/1 ";
const limit = 512;
const messages = {
  policy: "Folder blocked by device policy.",
  off: "File listing is turned off on that device.",
  ENOENT: "Folder not found on that device.",
  EACCES: "Permission denied on that device.",
  EPERM: "Permission denied on that device.",
  ENOTDIR: "Not a folder on that device.",
  invalid: "Invalid folder request.",
  failed: "Could not list that folder on that device.",
};
const encode = (value: object) => Buffer.from(JSON.stringify(value));
export function meshPath(path: string): string {
  const relative =
    path === "~"
      ? ""
      : path.startsWith("~/") || path.startsWith("~" + sep)
        ? "." + path.slice(1)
        : path;
  return resolve(homedir(), relative);
}
export function answerList(
  root: string,
  read: typeof folderPage = folderPage,
): MeshAnswer["handle"] {
  return async (request, _peer, signal) => {
    if (!readLiveMeshNodeConfig(root).files) return encode({ error: "off" });
    try {
      const { path, cursor } = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          request.subarray(listPrefix.length),
        ),
      ) as Record<string, unknown>;
      if (
        typeof path !== "string" ||
        typeof cursor !== "string" ||
        path.includes("\0")
      )
        return encode({ error: "invalid" });
      const folder = meshPath(path);
      const policy = filePolicy(root, "list_directory");
      policy(folder);
      const real = canonicalPath(folder);
      policy(real);
      const page = await withFolder(
        real,
        async (at, verify) => {
          const result = await read(at, cursor, limit, (name) => {
            try {
              policy(join(folder, name));
              if (real !== folder) policy(join(real, name));
              return true;
            } catch {
              return false;
            }
          });
          verify();
          return result;
        },
        false,
      );
      signal.throwIfAborted();
      return encode(
        readLiveMeshNodeConfig(root).files ? page : { error: "off" },
      );
    } catch (error) {
      const code = errorCode(error);
      return encode({
        error: code && Object.hasOwn(messages, code) ? code : "failed",
      });
    }
  };
}
type Page = Awaited<ReturnType<typeof folderPage>>;
export async function gatherList(
  channel: Pick<MeshExchangeChannel, "exchange">,
  signal: AbortSignal,
  path: string,
): Promise<Page | { error: string }> {
  const entries: Page["entries"] = [];
  let cursor = "";
  const invalid = {
    error:
      "Invalid listing reply. Upgrade Forge and restart the listener on that device.",
  };
  for (;;) {
    const request = Buffer.from(listPrefix + JSON.stringify({ path, cursor }));
    const reply = await channel.exchange(request, signal);
    try {
      const page = JSON.parse(Buffer.from(reply).toString()) as Page & {
        error?: keyof typeof messages;
      };
      if (
        page.error &&
        typeof page.error === "string" &&
        Object.hasOwn(messages, page.error)
      )
        return { error: messages[page.error] };
      if (!Array.isArray(page.entries) || page.entries.length > limit)
        return invalid;
      for (const item of page.entries) {
        if (
          typeof item.name !== "string" ||
          item.name <= cursor ||
          !["file", "folder", "link", "other"].includes(item.kind) ||
          !Number.isFinite(item.size ?? 0) ||
          !Number.isFinite(item.modifiedMs ?? 0)
        )
          return invalid;
        cursor = item.name;
        entries.push(item);
      }
      if (page.cursor === undefined) return { entries };
      if (page.entries.length !== limit || page.cursor !== cursor)
        return invalid;
    } catch {
      return invalid;
    }
  }
}
