import { errorCode, canonicalPath } from "../adapters/fs/durable-io.ts";
import { homedir } from "node:os";
import { filePolicy, withFolder } from "./mesh-file-access.ts";
import { join, resolve, sep } from "node:path";
import {
  folderPage,
  FolderListingLimit,
  sortedFolderNames,
  checkFolderRead,
  listedEntry,
} from "../adapters/fs/durable-io.ts";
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
  read?: typeof folderPage,
  names?: Parameters<typeof sortedFolderNames>[2],
  now: () => number = Date.now,
  limits?: Parameters<typeof sortedFolderNames>[3],
): MeshAnswer["handle"] {
  type Listing = {
    peer: Parameters<MeshAnswer["handle"]>[1];
    folder: string;
    real: string;
    items: Awaited<ReturnType<typeof sortedFolderNames>>;
    index: number;
    cursor: string;
    expires: number;
    release: () => void;
    expire: () => void;
  };
  const active = new Map<AbortSignal, Listing>();
  const ttl = 15_000;
  function reserve(
    signal: AbortSignal,
    peer: Listing["peer"],
    folder: string,
    real: string,
  ) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const release = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", release);
      if (active.get(signal) === listing) active.delete(signal);
    };
    const listing: Listing = {
      peer,
      folder,
      real,
      items: [],
      index: 0,
      cursor: "",
      expires: 0,
      release,
      expire() {
        listing.expires = now() + ttl;
        timer = setTimeout(release, ttl);
        timer.unref();
      },
    };

    active.set(signal, listing);
    signal.addEventListener("abort", release, { once: true });
    if (signal.aborted) release();

    return listing;
  }
  return async (request, peer, signal) => {
    const previous = active.get(signal);
    previous?.release();
    let current: Listing | undefined;
    try {
      signal.throwIfAborted();
      if (!readLiveMeshNodeConfig(root).files) return encode({ error: "off" });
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
          const allowed = (name: string) => {
            try {
              policy(join(folder, name));
              if (real !== folder) policy(join(real, name));
              return true;
            } catch {
              return false;
            }
          };
          const readPage = async () => {
            signal.throwIfAborted();
            const result = await (read ?? folderPage)(
              at,
              cursor,
              limit,
              allowed,
            );
            verify();
            return result;
          };
          if (read || active.size >= 4) return readPage();
          const resume =
            previous &&
            cursor &&
            previous.cursor === cursor &&
            previous.peer === peer &&
            previous.folder === folder &&
            previous.real === real &&
            previous.expires > now();
          const listing = reserve(signal, peer, folder, real);
          current = listing;
          if (resume && previous) {
            await checkFolderRead(at);
            listing.items = previous.items;
            listing.index = previous.index;
          } else {
            try {
              listing.items = await sortedFolderNames(
                at,
                signal,
                names,
                limits,
              );
            } catch (error) {
              if (!(error instanceof FolderListingLimit)) throw error;
              listing.release();
              current = undefined;
              return readPage();
            }
          }
          const selected: Listing["items"] = [];
          while (listing.index < listing.items.length) {
            const item = listing.items[listing.index++]!;
            if (item.name <= cursor || !allowed(item.name)) continue;
            if (selected.length === limit) {
              listing.index--;
              listing.cursor = selected[limit - 1]!.name;
              break;
            }
            selected.push(item);
          }
          const entries = await Promise.all(
            selected.map((item) => listedEntry(at, item)),
          );
          const result = {
            entries,
            ...(listing.cursor && { cursor: listing.cursor }),
          };
          verify();
          return result;
        },
        false,
      );
      signal.throwIfAborted();
      if (!readLiveMeshNodeConfig(root).files) return encode({ error: "off" });
      const reply = encode(page);
      if (current?.cursor) {
        current.expire();
        current = undefined;
      }
      return reply;
    } catch (error) {
      const code = errorCode(error);
      return encode({
        error: code && Object.hasOwn(messages, code) ? code : "failed",
      });
    } finally {
      current?.release();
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
