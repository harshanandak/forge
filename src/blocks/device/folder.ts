import { randomUUID } from "node:crypto";
import type {
  DeviceFiles,
  OpenDeviceFolder,
  ReadOnlyDeviceFiles,
} from "../../ports/device-files.ts";
import { eligibleFolder } from "./paths.ts";

const remote = new Set([
  "sshd",
  "sshd-session",
  "dropbear",
  "mosh-server",
  "telnetd",
]);
export function localLogin(
  env: Readonly<Record<string, string | undefined>>,
  pid: number,
  read: (
    pid: number,
  ) => { name: string; words?: readonly string[]; parent: number } | undefined,
): boolean {
  const marker =
    /^(SSH_|TMUX|STY$|XRDP|VNC|REMOTEHOST|VSCODE|CODESPACES|GITPOD|WETTY|TTYD|WEBTERM)/i;
  if (
    Object.keys(env).some((key) => marker.test(key) && env[key] !== undefined)
  )
    return false;
  const seen = new Set<number>();
  while (Number.isSafeInteger(pid) && pid > 0 && !seen.has(pid)) {
    seen.add(pid);
    const entry = read(pid);
    if (
      !entry ||
      [entry.name, ...(entry.words ?? [])].some(
        (word) =>
          remote.has(word.split("/").at(-1)!) ||
          /tmux|screen|xrdp|vnc|code-server|vscode|wetty|ttyd|webterm|shellinabox|gotty|jetbrains|remote-dev/i.test(
            word,
          ),
      )
    )
      return false;
    if (pid === 1) return entry.parent === 0;
    pid = entry.parent;
  }
  return false;
}

export interface FolderIdentity {
  readonly person: string;
  readonly device: string;
  readonly project: string;
  readonly block: string;
  readonly blockDigest: string;
}
export interface FolderDevice {
  readonly reader: ReadOnlyDeviceFiles;
  readonly files: Pick<DeviceFiles, "read" | "write" | "remove" | "lock">;
  readonly home: string;
  readonly protectedRoots: readonly string[];
  atDevice(): boolean;
  clock(): { readonly now: number; readonly uptimeMs: number };
}
const key = "folder.json";
const CHOICE_LIFETIME_MS = 86_400_000;

function ownerOf(who: FolderIdentity): string {
  const { person, device, project, block, blockDigest } = who;
  return JSON.stringify([person, device, project, block, blockDigest]);
}
async function open(
  { reader, home, protectedRoots }: FolderDevice,
  path: string,
): Promise<{ folder: OpenDeviceFolder; directory: string } | undefined> {
  if (!reader.supported) return;
  let directory = "";
  const opened = await reader.openChosenFolder(path, (evidence) => {
    directory = evidence.identity;
    return eligibleFolder(path, { home, protectedRoots, ...evidence });
  });
  return opened.ok ? { folder: opened.folder, directory } : undefined;
}

export async function choose(
  device: FolderDevice,
  identity: FolderIdentity,
  path: string,
): Promise<string | undefined> {
  if (!device.reader.supported || !device.atDevice()) return;
  const opened = await open(device, path);
  if (!opened) return;
  try {
    const lock = device.files.lock();
    try {
      const { now: chosenAt, uptimeMs } = device.clock();
      const { directory } = opened;
      const owner = ownerOf(identity);
      const folderId = randomUUID();
      const record = { path, directory, owner, folderId, chosenAt, uptimeMs };
      device.files.write(key, JSON.stringify(record));
      return folderId;
    } finally {
      lock.release();
    }
  } finally {
    await opened.folder.close();
  }
}

function stored(files: FolderDevice["files"]): Record<string, unknown> {
  try {
    const data: unknown = JSON.parse(files.read(key) ?? "null");
    return data && typeof data === "object" ? { ...data } : {};
  } catch {
    return {};
  }
}
function current(chosenAt: unknown, startMs: unknown, device: FolderDevice) {
  if (typeof chosenAt !== "number" || typeof startMs !== "number") return false;
  const { now, uptimeMs } = device.clock();
  const running = uptimeMs < startMs ? uptimeMs : uptimeMs - startMs;
  const age = now - chosenAt;
  return age >= 0 && Math.max(age, running) < CHOICE_LIFETIME_MS;
}
export async function chosen(
  device: FolderDevice,
  identity: FolderIdentity,
): Promise<
  { path: string; folderId: string; folder: OpenDeviceFolder } | undefined
> {
  if (!device.reader.supported) return;
  const record = stored(device.files);
  const { path, folderId } = record;
  if (
    typeof path !== "string" ||
    typeof folderId !== "string" ||
    record.owner !== ownerOf(identity) ||
    !current(record.chosenAt, record.uptimeMs, device)
  )
    return;
  const opened = await open(device, path);
  if (!opened) return;
  const latest = stored(device.files);
  if (
    opened.directory === record.directory &&
    JSON.stringify(latest) === JSON.stringify(record) &&
    current(record.chosenAt, record.uptimeMs, device)
  )
    return { path, folderId, folder: opened.folder };
  await opened.folder.close();
}

export function forget(
  device: Pick<FolderDevice, "reader" | "files">,
): boolean {
  if (!device.reader.supported) return false;
  const lock = device.files.lock();
  try {
    let existed: boolean;
    try {
      existed = device.files.read(key) !== undefined;
    } catch {
      existed = true;
    }
    device.files.remove(key);
    return existed;
  } finally {
    lock.release();
  }
}
