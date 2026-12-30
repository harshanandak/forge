import { nodeRemedy } from "../version.ts";
import { packageManager } from "../adapters/process/doctor-host.ts";
import { senderRuntimeSupported } from "../adapters/process/report-sender-launch.ts";

export const diskLimit = 95;
const remedies = {
  distribution: "Use Debian or Ubuntu.",
  libc: "Use a system with glibc.",
  architecture: "Use x64 or arm64.",
  root: "Sign in as a non-root user.",
  ownership: "Use a home folder owned by your account.",
  launcher: "Resolve the unexpected Forge launcher on the search path.",
  git: "Install Git.",
  certificates: "Install readable CA certificates.",
  packageManager: `Install ${packageManager}.`,
  ps: "Install ps from procps.",
  df: "Install df from coreutils.",
  cat: "Install cat from coreutils.",
  vmstat: "Make the virtual memory statistics readable.",
  prefix: "Provide a writable local installation folder in your home.",
  node: `${nodeRemedy}`,
  disk: `Reduce home disk usage below ${diskLimit}%.`,
};
type Code = keyof typeof remedies;
type Facts = Partial<Record<Code, boolean>>;
const codes = Object.keys(remedies) as Code[];
const refusals = new Set<Code>([
  "distribution",
  "libc",
  "architecture",
  "root",
  "ownership",
  "launcher",
]);

export function prerequisites(facts: Facts): {
  status: "failed" | "not finished" | "pass";
  problems: { code: Code; remedy: string; failed: boolean }[];
} {
  const problems = codes
    .filter((code) => facts[code] !== true)
    .map((code) => ({
      code,
      remedy: remedies[code],
      failed: refusals.has(code) && facts[code] === false,
    }));
  const status = problems.some((p) => p.failed)
    ? "failed"
    : problems.length
      ? "not finished"
      : "pass";
  return { status, problems };
}

export function parseHost(text: string): Facts | undefined {
  const fields = text.split("\n");
  if (fields.pop() !== "" || fields.length !== codes.length) return;
  const disk = fields.pop()!;
  const node = fields.pop()!;
  if (
    !/^(?:unknown|100|[1-9]?[0-9])$/.test(disk) ||
    !/^(?:missing|v?(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2})$/.test(node)
  )
    return;
  const facts: Facts = {
    disk: Number(disk) < diskLimit,
    node: senderRuntimeSupported({
      execPath: "",
      versions: { node: node.replace(/^v/, "") },
    }),
  };
  for (const [i, field] of fields.entries()) {
    if (field !== "y" && field !== "n" && field !== "u") return;
    if (field !== "u") facts[codes[i]!] = field === "y";
  }
  return facts;
}
