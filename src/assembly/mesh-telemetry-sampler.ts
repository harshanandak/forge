import { cpus } from "node:os";
import { diskSpace, nodeProjectFiles } from "../adapters/fs/project-files.ts";
import { setTimeout as delay } from "node:timers/promises";
import { ForgeFailure } from "../contract/failure.ts";
import type { Metrics } from "../contract/mesh-telemetry.ts";

interface Source {
  cpus: typeof cpus;
  readCpuFile?: (file: "cpu.max" | "cpu.stat") => string;
  now?: () => number;
  platform: NodeJS.Platform;
  availableMemory: () => number;
  disk: (
    path: string,
  ) => Promise<{ bavail: bigint; bsize: bigint; blocks: bigint }>;
}
function unavailable(): never {
  throw new ForgeFailure({
    code: "UNAVAILABLE",
    message: "Mesh metrics unavailable",
    retry: "never",
  });
}
const cgroup = nodeProjectFiles("/sys/fs/cgroup");
function quotaSnapshot(source: Source, count: number) {
  if (source.platform !== "linux" || !source.readCpuFile) return;
  try {
    const max = /^(\d+)[ \t]+(\d+)$/.exec(source.readCpuFile("cpu.max").trim());
    if (!max) return;
    const quota = Number(max[1]),
      period = Number(max[2]);
    if (![quota, period].every((n) => Number.isSafeInteger(n) && n > 0)) return;
    const cores = quota / period;
    if (cores >= count) return;
    const lines = source
      .readCpuFile("cpu.stat")
      .split("\n")
      .filter((line) => line.startsWith("usage_usec"));
    if (lines.length !== 1) return;
    const usage = Number(/^usage_usec[ \t]+(\d+)$/.exec(lines[0]!.trim())?.[1]);
    if (Number.isSafeInteger(usage))
      return { cores, usage, time: source.now?.() ?? performance.now() };
  } catch {
    return;
  }
}
type Quota = ReturnType<typeof quotaSnapshot>;
function quotaPressure(a: Quota, b: Quota) {
  if (!a || !b || a.cores !== b.cores || b.usage < a.usage) return;
  const capacity = (b.time - a.time) * 1000 * a.cores;
  if (capacity > 0)
    return Math.min(100, Math.round((100 * (b.usage - a.usage)) / capacity));
}
function snapshot(source: Source, previous?: number[][]) {
  const list = source.cpus();
  if (previous && previous.length !== list.length) unavailable();
  let idle = 0,
    total = 0;
  const counters = list.map(({ times }, core) => {
    idle += times.idle;
    const values = [
      times.idle,
      times.user,
      times.nice,
      times.sys,
      source.platform === "win32" ? 0 : times.irq,
    ];
    for (const [index, n] of values.entries()) {
      if (previous && n < previous[core]![index]!) unavailable();
      if (!Number.isSafeInteger(n) || n < 0) unavailable();
      total += n;
    }
    return values;
  });
  if (!Number.isSafeInteger(total) || total <= 0) unavailable();
  return { idle, total, counters, quota: quotaSnapshot(source, list.length) };
}
export async function sampleMeshTelemetry(
  path: string,
  signal: AbortSignal,
  source: Source = {
    cpus,
    platform: process.platform,
    availableMemory: () => process.availableMemory(),
    disk: diskSpace,
    readCpuFile: (file) => Buffer.from(cgroup.read(file, 16384)).toString(),
  },
): Promise<Metrics> {
  try {
    signal.throwIfAborted();
    const a = snapshot(source);
    await delay(250, undefined, { signal });
    const b = snapshot(source, a.counters);
    const total = b.total - a.total,
      idle = b.idle - a.idle;
    const free = source.availableMemory();
    const { bavail, bsize, blocks } = await source.disk(path);
    signal.throwIfAborted();
    if (
      total <= 0 ||
      idle < 0 ||
      idle > total ||
      !Number.isSafeInteger(free) ||
      free < 0 ||
      bavail < 0n ||
      bsize <= 0n ||
      blocks <= 0n ||
      bavail > blocks
    )
      unavailable();
    const freeDiskMb = Number((bavail * bsize) / 1048576n);
    if (!Number.isSafeInteger(freeDiskMb)) unavailable();
    return {
      cpuPressurePct:
        quotaPressure(a.quota, b.quota) ??
        Math.round((100 * (total - idle)) / total),
      freeMemoryMb: Math.floor(free / 1048576),
      freeDiskMb,
    };
  } catch {
    signal.throwIfAborted();
    return unavailable();
  }
}
