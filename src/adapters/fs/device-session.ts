import { deviceSource } from "./device-identity.ts";
import { localLogin } from "../../blocks/device/folder.ts";
export function localSeat(
  env: NodeJS.ProcessEnv,
  pid: number,
  uid: number,
  read: (path: string) => string = (path: string) =>
    new TextDecoder().decode(deviceSource(path)),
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
      info.some((line) => /^SEAT=seat[\w-]+$/.test(line)) &&
      localLogin(env, pid, (current) => {
        const stat = read(`/proc/${current}/stat`);
        const fields = /^(\d+) \((.+)\) \S (\d+) /s.exec(stat);
        if (!fields?.[2] || Number(fields[1]) !== current) return;
        const args = read(`/proc/${current}/cmdline`)
          .split("\0")
          .slice(0, 2)
          .join(" ");
        return { name: fields[2] + " " + args, parent: Number(fields[3]) };
      })
    );
  } catch {
    return false;
  }
}
