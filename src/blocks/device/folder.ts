import { randomUUID } from "node:crypto";
import type { DeviceFiles } from "../../ports/device-files.ts";
import { decideDeviceRead } from "./policy.ts";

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
type Identity = {
  person: string;
  device: string;
  project: string;
  blockDigest: string;
};
type Files = Pick<DeviceFiles, "read" | "write" | "remove">;
const key = "folder.json";
function binding(identity: Identity) {
  return {
    person: identity.person,
    requestingDevice: identity.device,
    targetDevice: identity.device,
    project: identity.project,
    blockDigest: identity.blockDigest,
    zone: "local",
    assignmentGeneration: 1,
    deviceRevocation: 0,
    personRevocation: 0,
    grantRevocation: 0,
  };
}
export function choose(
  files: Files,
  identity: Identity,
  path: string,
  now: number,
): void {
  const grant = {
    ...binding(identity),
    folderId: randomUUID(),
    folderGeneration: now,
    grantRevision: now,
    expiresAt: now + 86400000,
  };
  files.write(
    key,
    JSON.stringify({
      path,
      list: { ...grant, operation: "list" },
      read: { ...grant, operation: "read" },
    }),
  );
}
export function forget(files: Files): void {
  files.remove(key);
}
export function chosen(
  files: Files,
  identity: Identity,
  operation: "list" | "read",
  now: number,
): { path: string; folderId: unknown } | undefined {
  const data = files.read(key);
  if (!data) return;
  let stored: unknown;
  try {
    stored = JSON.parse(data);
  } catch {
    return;
  }
  if (
    !stored ||
    typeof stored !== "object" ||
    !("path" in stored) ||
    typeof stored.path !== "string" ||
    !("list" in stored) ||
    !("read" in stored)
  )
    return;
  const grant = stored[operation];
  if (!grant || typeof grant !== "object") return;
  const decision = decideDeviceRead(
    { ...grant, ...binding(identity), operation, caller: "cli" },
    grant,
    now,
  );
  if (decision.allowed)
    return { path: stored.path, folderId: decision.request.folderId };
}

export function forgetRecord(files: Files): {
  raw: string | undefined;
  path: string | undefined;
} {
  const raw = files.read(key);
  let path: string | undefined;
  try {
    const data: unknown = JSON.parse(raw ?? "null");
    if (
      data &&
      typeof data === "object" &&
      "path" in data &&
      typeof data.path === "string"
    )
      path = data.path;
  } catch {
    path = undefined;
  }
  return { raw, path };
}
