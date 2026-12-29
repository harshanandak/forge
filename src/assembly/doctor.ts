import { validateWithSchema } from "../contract/schema.ts";
import { validateResultEnvelope } from "../generated/validators.ts";
import inputSchema from "../core/config/schemas/doctor.input.json" with { type: "json" };
import outputSchema from "../core/config/schemas/doctor.output.json" with { type: "json" };
import { FORGE_PACKAGE, findForge, programName } from "./doctor-program.ts";
import { sshOptions } from "./ssh-options.ts";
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
  hosts: readonly string[] = [],
): Promise<ResultEnvelope> {
  const end = now() + 20000;
  if (hosts.length && validateWithSchema(inputSchema, { host: hosts }).length)
    refuse(
      "INPUT_INVALID",
      "Use up to 16 distinct SSH destinations (name or user@name).",
    );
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
  if (!hosts.length) return outcome(checks);
  const local = outcome(checks);
  const limit = 65536;
  async function launch(host: string, command: string) {
    try {
      const system =
        platform === "win32"
          ? { SystemRoot: process.env.SystemRoot ?? "C:\\Windows", PATH: "" }
          : { PATH: env.PATH };
      const exe = port.resolve(
        "SystemRoot" in system && system.SystemRoot
          ? join(system.SystemRoot, "System32", "OpenSSH", "ssh.exe")
          : "/usr/bin/ssh",
        system,
      );
      const timeoutMs = Math.min(8000, Math.floor(end - now()));
      if (exe.kind !== "resolved" || timeoutMs <= 0 || signal?.aborted) return;
      const r = await port.run(
        exe,
        [
          ...sshOptions(
            "BatchMode=yes",
            "ForwardX11=no",
            "ClearAllForwardings=yes",
            "ConnectTimeout=5",
          ),
          "--",
          host,
          command,
        ],
        {
          cwd: root,
          env: system,
          timeoutMs,
          maxOutputBytes: limit,
          sensitive: true,
          ...(signal ? { signal } : {}),
        },
      );
      if (
        r.timedOut ||
        r.truncated ||
        r.supervision?.confirmed === false ||
        now() > end ||
        Buffer.byteLength(r.stdout) > limit
      )
        return;
      return r;
    } catch {
      return;
    }
  }
  async function remote(host: string, command: string) {
    try {
      const r = await launch(host, command);
      if (!r) return;
      const parsed = validateResultEnvelope(JSON.parse(r.stdout));
      if (
        !parsed.ok ||
        parsed.value.op !== "doctor.run" ||
        validateWithSchema(outputSchema, parsed.value.result).length
      )
        return;
      const raw = (parsed.value.result as { checks: Record<string, Reading> })
        .checks;
      const known = Object.fromEntries(
        outputSchema.properties.checks.required.map((name) => [
          name,
          { status: raw[name]!.status },
        ]),
      );
      const summary = outcome(known);
      if (
        summary.status !== parsed.value.status ||
        r.exitCode !== (summary.ok ? 0 : summary.status === "FAIL" ? 1 : 2)
      )
        return;
      if (
        summary.status === "INCOMPLETE" &&
        !Object.values(known).some((c) => c.status === unfinished)
      )
        return;
      return known;
    } catch {
      return;
    }
  }
  for (const host of hosts) {
    const program = await findForge((command) => launch(host, command));
    if (program.kind === "missing") {
      checks[host + "/doctor"] = { status: unfinished, detail: program.detail };
      continue;
    }
    const { path, version } = program;
    checks[host + "/program"] = {
      status: "pass",
      detail: `${programName(path)} is ${FORGE_PACKAGE} ${version}.`,
    };
    const readings = await remote(host, program.doctor);
    if (readings) {
      for (const [name, reading] of Object.entries(readings))
        checks[host + "/" + name] = reading;
    } else
      checks[host + "/doctor"] = {
        status: unfinished,
        detail:
          "Could not read a complete report from that program. It may be too old to have doctor; update it there.",
      };
  }
  const combined = outcome(checks);
  if (!combined.ok && combined.status !== local.status)
    return {
      ...combined,
      error: {
        ...combined.error,
        message:
          combined.status === "FAIL"
            ? "Remote checks failed."
            : "Remote checks did not finish.",
      },
    };
  return combined;
}

export function doctorShareFailureMessage(platform: NodeJS.Platform): string {
  const warning =
    "Could not finish saving a private report. If the file is there, check it before sharing";
  if (platform !== "win32")
    return warning + "; otherwise choose a new file in a private folder.";
  return (
    warning +
    ". To retry on Windows, choose an unused filename on a local drive. Avoid '..' in the path. " +
    "Create a new folder outside Git, such as ForgeReports in your home folder. " +
    "Only on the new folder, open Properties > Security > Advanced, disable inheritance and keep just one permission entry for your account with Full control for this folder, subfolders and files. " +
    "Extra SYSTEM or Administrators entries prevent saving. " +
    'PowerShell example: forge doctor --share "$HOME\\ForgeReports\\health-new.json"'
  );
}

export function shareDoctor(
  report: ResultEnvelope,
  root: string,
  file: string,
  env: Readonly<Record<string, string | undefined>>,
  destinations: readonly string[] = [],
): ResultEnvelope {
  const present = (...values: (string | undefined)[]) =>
    values.filter((value): value is string => !!value);
  function redact() {
    try {
      const user = userInfo();
      const hosts = present(hostname(), env.HOSTNAME, env.COMPUTERNAME);
      const users = present(user.username, env.USER, env.USERNAME, env.LOGNAME);
      for (const destination of destinations) {
        const parts = destination.split("@");
        hosts.push(parts.pop()!);
        users.push(...parts);
      }
      return redactDoctorReport(report, {
        hosts: [...hosts, ...hosts.map((name) => name.split(".")[0]!)],
        users,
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
    refuse("DOCTOR_SHARE_FAILED", doctorShareFailureMessage(process.platform));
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
