import { randomUUID } from "node:crypto";
import { hostname, homedir, userInfo } from "node:os";
import { writePrivateTextAtomic } from "../adapters/fs/durable-io.ts";
import { refuse } from "../core/trust/index.ts";
import { writeToken } from "./private-token.ts";
import { redactDoctorReport } from "./doctor-redactor.ts";
import { basename, join, resolve } from "node:path";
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
  const base = { op: "doctor.run", warnings: [], result };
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
  const rows = df?.split("\n").slice(1);
  const valid =
    rows?.length &&
    rows.every((line) =>
      /^.+?\s+\d+\s+-?\d+\s+-?\d+\s+(?:\d+%|-)\s+\/.*$/.test(line),
    );
  checks.filesystems = {
    status: !unix ? unavailable : valid ? "pass" : unfinished,
  };
  const measure = `
    const fs = require("node:fs");
    const [project, device] = process.argv.slice(1);
    let parent = device;
    while (!fs.lstatSync(parent, {throwIfNoEntry:false}))
      parent = require("node:path").dirname(parent);
    for (const path of [project, parent]) {
      if (!fs.statSync(path).isDirectory()) throw Error();
      const {blocks, bfree, bavail} = fs.statfsSync(path);
      const used = blocks - bfree;
      const total = used + bavail;
      const percent = Math.ceil(100 * used / total);
      if (!total || ![blocks, bfree, bavail, used, total, percent].every(Number.isFinite)) throw Error();
      console.log(percent);
    }
  `;
  const reading = unix
    ? await read(process.execPath, ["-e", measure, root, device])
    : undefined;
  const usage = reading?.split("\n").map(Number) ?? [];
  checks.disk = {
    status: !unix
      ? unavailable
      : usage.length !== 2 || !usage.every(Number.isFinite)
        ? unfinished
        : usage.some((n) => n >= 95)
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
      /^(?:(?:\S*\/)?node\s+)?(?:\S*\/)?(forge(?:-daemon)?)(?:\.[jt]s)?(?:\s|$)/.exec(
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

export function shareDoctor(
  report: ResultEnvelope,
  root: string,
  file: string,
  env: Readonly<Record<string, string | undefined>>,
): ResultEnvelope {
  const present = (...values: (string | undefined)[]) =>
    values.filter((value): value is string => !!value);
  function redact() {
    try {
      const user = userInfo();
      const hosts = present(hostname(), env.HOSTNAME, env.COMPUTERNAME);
      return redactDoctorReport(report, {
        hosts: [...hosts, ...hosts.map((name) => name.split(".")[0]!)],
        users: present(user.username, env.USER, env.USERNAME, env.LOGNAME),
        homes: present(user.homedir, homedir(), env.HOME, env.USERPROFILE),
      });
    } catch {
      return undefined;
    }
  }
  const safe = redact();
  if (!safe?.ok)
    refuse(
      "DOCTOR_SHARE_FAILED",
      "Could not safely redact the report. No file was written.",
    );
  const path = resolve(root, file);
  try {
    if (process.platform === "win32")
      writeToken(root, file, Buffer.from(safe.text)).release();
    else writePrivateTextAtomic(path, safe.text, undefined, "exclusive");
  } catch {
    refuse(
      "DOCTOR_SHARE_FAILED",
      "Could not finish saving a private report. If the file is there, check it before sharing; otherwise choose a new file in a private folder.",
    );
  }
  return {
    ...report,
    result: {
      ...(report.result as object),
      share:
        "Saved " +
        basename(path) +
        ". Nothing was uploaded. Read the report before sending it.",
    },
  };
}
