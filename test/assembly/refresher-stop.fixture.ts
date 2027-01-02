import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { powerShellArgs } from "../powershell.ts";
import {
  processStartTime,
  whileWindowsIdIsHeld,
} from "../tools/owned-process.ts";
import { until } from "./remote-ssh-host.fixture.ts";

export function refresherOwner(lock: string) {
  if (!existsSync(lock)) return;
  return readdirSync(lock).find((name) =>
    /^owner-[1-9]\d*-[a-f0-9-]{36}$/.test(name),
  );
}

export async function stopRefresher(lock: string, owner?: string) {
  const markers = new Set(
    [owner, refresherOwner(lock)].filter((name) => name !== undefined),
  );

  if (!markers.size && existsSync(lock))
    throw new Error("Missing refresher owner");
  const results = await Promise.allSettled(
    [...markers].map((marker) => stopOwner(lock, marker)),
  );
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
  }
}

async function stopOwner(lock: string, marker: string) {
  const pid = Number(marker.split("-")[1]);
  const gone = () => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
      throw error;
    }
  };
  if (!existsSync(join(lock, marker))) {
    await until("detached refresher exit", gone, 3000);
    return;
  }
  if (process.platform === "win32") {
    whileWindowsIdIsHeld(pid, () => {
      const started = processStartTime(pid)?.split(":")[1];
      const path = join(lock, marker);
      if (!started || !existsSync(path)) return false;
      const created = statSync(path, { bigint: true }).birthtimeNs;
      const epoch = 116444736000000000n;
      if ((BigInt(started) - epoch) * 100n > created) return false;
      const query = `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`;
      const result = spawnSync("powershell.exe", powerShellArgs(query), {
        encoding: "utf8",
        windowsHide: true,
        timeout: 3000,
      });
      return (
        result.status === 0 &&
        result.stdout.includes(join("bin", "cloud-reply-refresher.js")) &&
        existsSync(path) &&
        !gone() &&
        process.kill(pid, "SIGKILL")
      );
    });
  } else if (!gone()) process.kill(pid, "SIGKILL");
  await until("detached refresher exit", gone, 3000);
}
