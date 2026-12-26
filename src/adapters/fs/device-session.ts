import { closeSync, openSync, readSync, realpathSync } from "node:fs";
function bounded(path: string) {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(65537);
    let used = 0;
    while (used < buffer.length) {
      const size = readSync(fd, buffer, used, buffer.length - used, null);
      if (!size) return buffer.toString("utf8", 0, used);
      used += size;
    }
    throw new Error("Session record too large");
  } finally {
    closeSync(fd);
  }
}
function program(line: string, executable: string) {
  const [exe, ...args] = line.split("\0");
  if (!exe) throw new Error("Missing executable");
  if (
    !/(?:^|\/)(?:node(?:js)?|bun|deno|python[.\d]*|ruby|perl|php)$/i.test(
      executable,
    ) &&
    !/(?:^|\/)(?:node(?:js)?|bun|deno|python[.\d]*|ruby|perl|php)$/i.test(exe)
  )
    return exe;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (
      [
        "-r",
        "--require",
        "--import",
        "--loader",
        "--experimental-loader",
        "-W",
        "-X",
      ].includes(flag)
    ) {
      i++;
      continue;
    }
    if (!flag.startsWith("-")) return exe + " " + flag;
  }
  return exe;
}
import { localLogin } from "../../blocks/device/folder.ts";
export function localSeat(
  env: NodeJS.ProcessEnv,
  pid: number,
  uid: number,
  read: (path: string) => string = bounded,
  executable: (path: string) => string = read === bounded
    ? realpathSync
    : () => "terminal",
): boolean {
  try {
    const id = /(?:^|\/)session-([a-z0-9]+)\.scope(?:\/|$)/m.exec(
      read(`/proc/${pid}/cgroup`),
    )?.[1];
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
        const binary = executable(`/proc/${current}/exe`);
        const args =
          binary + " " + program(read(`/proc/${current}/cmdline`), binary);
        return { name: fields[2] + " " + args, parent: Number(fields[3]) };
      })
    );
  } catch {
    return false;
  }
}
