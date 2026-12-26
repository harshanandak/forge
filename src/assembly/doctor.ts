import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProcessPort } from "../ports/process.ts";
import type { ResultEnvelope } from "../generated/types.ts";

const unfinished = "not finished",
  unavailable = "not available on this system";
type Reading = {
  status: "pass" | "failed" | typeof unfinished | typeof unavailable;
  detail?: string;
};
export function outcome(checks: Record<string, Reading>): ResultEnvelope {
  const result = {
    checks,
    otherMcpServers: "Other MCP servers were not checked.",
  };
  const values = Object.values(checks).map((c) => c.status);
  const base = { op: "doctor.check", warnings: [], result };
  if (values.includes("failed"))
    return {
      ...base,
      ok: false,
      status: "FAIL",
      error: {
        code: "DOCTOR_FAILED",
        message: "Local checks failed.",
        retry: "never",
      },
    };
  if (values.includes(unfinished) || !values.includes("pass"))
    return {
      ...base,
      ok: false,
      status: "INCOMPLETE",
      error: {
        code: "UNAVAILABLE",
        message: "Local checks did not finish.",
        retry: "safe",
      },
    };
  return { ...base, ok: true, status: "OK" };
}

export async function doctor(
  port: ProcessPort,
  root: string,
  device: string,
  platform: NodeJS.Platform = process.platform,
  now: () => number = () => performance.now(),
  signal?: AbortSignal,
): Promise<ResultEnvelope> {
  const end = now() + 20000;
  const checks: Record<string, Reading> = {};
  const isolated = join(root, ".doctor-" + randomUUID());
  const env = {
    PATH: "/usr/bin:/bin",
    LC_ALL: "C",
    HOME: isolated,
    USERPROFILE: isolated,
    FORGE_DEVICE_ROOT: isolated,
    FORGE_HOME: isolated,
    XDG_CONFIG_HOME: isolated,
  };
  async function read(path: string, args: string[], stdin?: string) {
    try {
      const exe = port.resolve(path, env);
      const timeoutMs = Math.min(4000, Math.floor(end - now()));
      if (exe.kind !== "resolved" || timeoutMs <= 0 || signal?.aborted) return;
      const r = await port.run(exe, args, {
        cwd: root,
        env,
        timeoutMs,
        maxOutputBytes: 4194304,
        sensitive: true,
        ...(stdin ? { stdin } : {}),
        ...(signal ? { signal } : {}),
      });
      if (
        !r.timedOut &&
        !r.truncated &&
        r.exitCode === 0 &&
        end >= now() &&
        r.supervision?.confirmed !== false
      )
        return r.stdout.trim();
    } catch {
      return;
    }
  }
  const ext = import.meta.url.endsWith(".ts") ? "ts" : "js";
  const entry = fileURLToPath(
    new URL("../../bin/forge." + ext, import.meta.url),
  );
  const stdin =
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "doctor", version: "1" },
      },
    }) + "\n";
  const reply = await read(process.execPath, [entry, "--mcp"], stdin);
  checks.mcp = { status: unfinished };
  try {
    const response = JSON.parse(reply ?? "null") as {
      jsonrpc?: unknown;
      id?: unknown;
      result?: {
        serverInfo?: { name?: unknown };
        protocolVersion?: unknown;
        capabilities?: unknown;
      };
    } | null;
    if (
      response?.jsonrpc === "2.0" &&
      response.id === 1 &&
      response.result?.serverInfo?.name === "forge" &&
      response.result.protocolVersion === "2025-06-18" &&
      response.result.capabilities
    )
      checks.mcp = { status: "pass" };
  } catch {
    checks.mcp = { status: unfinished };
  }
  const unix = platform === "linux" || platform === "darwin";
  const df = unix ? await read("/bin/df", ["-P"]) : undefined;
  const rows = df
    ?.split("\n")
    .slice(1)
    .map((line) =>
      /^.+?\s+\d+\s+-?\d+\s+-?\d+\s+(?:(\d+)%|-)\s+(\/.*)$/.exec(line),
    );
  const mounts = rows
    ?.flatMap((m) =>
      m
        ? [{ path: m[2]!, used: m[1] === undefined ? undefined : Number(m[1]) }]
        : [],
    )
    .sort((a, b) => b.path.length - a.path.length);
  const valid = mounts?.length && mounts.length === rows?.length;
  checks.filesystems = {
    status: !unix ? unavailable : valid ? "pass" : unfinished,
  };
  const locate = `
    const fs = require("node:fs");
    const [project, device] = process.argv.slice(1);
    let parent = device;
    while (!fs.lstatSync(parent, {throwIfNoEntry:false}))
      parent = require("node:path").dirname(parent);
    for (const path of [project, parent]) {
      if (!fs.statSync(path).isDirectory()) throw Error();
      process.stdout.write(fs.realpathSync.native(path) + String.fromCharCode(0));
    }
  `;
  const locations = valid
    ? await read(process.execPath, ["-e", locate, root, device])
    : undefined;
  const paths = locations?.split("\0") ?? [];
  if (paths.pop() !== "" || !paths.every((path) => path.startsWith("/")))
    paths.length = 0;
  const usage = paths.map(
    (path) =>
      mounts?.find(
        (m) =>
          m.path === "/" || path === m.path || path.startsWith(m.path + "/"),
      )?.used,
  );
  checks.disk = {
    status: !unix
      ? unavailable
      : usage.length !== 2 || usage.includes(undefined)
        ? unfinished
        : usage.some((n) => n! >= 95)
          ? "failed"
          : "pass",
  };
  const vm =
    platform === "linux" ? await read("/bin/cat", ["/proc/vmstat"]) : undefined;
  const kills = /^oom_kill\s+(\d+)$/m.exec(vm ?? "")?.[1];
  checks.memory =
    platform !== "linux"
      ? { status: unavailable }
      : kills === undefined
        ? { status: unfinished }
        : Number(kills) > 0
          ? {
              status: "pass",
              detail:
                "Out-of-memory kills happened since boot. Cannot tell which program was hit.",
            }
          : { status: "pass" };
  const ps = unix
    ? await read("/bin/ps", ["-Aww", "-o", "pid=,ppid=,etime=,args="])
    : undefined;
  const info: string[] = [];
  let readable = !!ps;
  for (const line of ps?.split("\n") ?? []) {
    const match = /^\s*(\d+)\s+(\d+)\s+([\d:-]+)\s+(.+)$/.exec(line);
    if (!match) {
      readable = false;
      break;
    }
    if (match[2] !== "1") continue;
    const role =
      /^(?:(?:\S*\/)?(?:node|bun)\s+)?(?:\S*\/)?(forge(?:-daemon)?)(?:\.[jt]s)?(?:\s|$)/.exec(
        match[4]!,
      )?.[1];
    if (role) info.push(role + " pid " + match[1] + " age " + match[3]);
  }
  checks.processes = {
    status: !unix ? unavailable : readable ? "pass" : unfinished,
    ...(info.length
      ? { detail: "Parent 1, intent unknown: " + info.join(", ") }
      : {}),
  };
  return outcome(checks);
}
