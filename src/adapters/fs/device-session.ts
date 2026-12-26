import { localLogin } from "../../blocks/device/folder.ts";
import { linuxDeviceFs } from "./durable-io.ts";

const MAX_SESSION_BYTES = 65536;
function bounded(path: string): string {
  const fd = linuxDeviceFs.openChild(path);
  try {
    const buffer = Buffer.alloc(MAX_SESSION_BYTES + 1);
    let used = 0;
    while (used < buffer.length) {
      const rest = buffer.subarray(used);
      const size = linuxDeviceFs.readChunk(fd, rest, rest.length);
      if (!size) return buffer.toString("utf8", 0, used);
      used += size;
    }
    throw new Error("Session record too large");
  } finally {
    linuxDeviceFs.close(fd);
  }
}
export function localSeat(
  env: NodeJS.ProcessEnv,
  pid: number,
  uid: number,
  read: (path: string) => string = bounded,
  executable: (path: string) => string = read === bounded
    ? linuxDeviceFs.readlink
    : () => "terminal",
): boolean {
  try {
    const id = new RegExp(
      String.raw`^(?:0:|[0-9]+:name=systemd):/user\.slice/user-${uid}\.slice/session-([a-z0-9]+)\.scope(?:/|$)`,
      "m",
    ).exec(read(`/proc/${pid}/cgroup`))?.[1];
    if (!id) return false;
    const info = read("/run/systemd/sessions/" + id).split("\n");
    return (
      info.includes("UID=" + uid) &&
      info.includes("REMOTE=0") &&
      info.includes("ACTIVE=1") &&
      info.includes("STATE=active") &&
      info.some((line) => /^SEAT=seat[\w-]+$/.test(line)) &&
      localLogin(env, pid, (current) => {
        const stat = read(`/proc/${current}/stat`);
        const fields = /^(\d+) \((.+)\) \S (\d+) /s.exec(stat);
        if (!fields?.[2] || Number(fields[1]) !== current) return;
        const words =
          current === pid ? [] : read(`/proc/${current}/cmdline`).split("\0");
        if (current !== pid && !words[0]) return;
        try {
          const binary = executable(`/proc/${current}/exe`).replace(
            / \(deleted\)$/,
            "",
          );
          if (!binary) return;
          words.push(binary.split("/").at(-1)!);
        } catch (error) {
          if (!(
            error instanceof Error &&
            "code" in error &&
            (error.code === "EACCES" || error.code === "EPERM")
          ))
            return;
          const owner = /^Uid:\s+(\d+)\b/m.exec(
            read(`/proc/${current}/status`),
          );
          if (current === pid || !owner || Number(owner[1]) !== 0) return;
        }
        return { name: fields[2], words, parent: Number(fields[3]) };
      })
    );
  } catch {
    return false;
  }
}
