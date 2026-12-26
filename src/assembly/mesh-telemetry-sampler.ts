import { cpus } from "node:os";
import { statfs } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { ForgeFailure } from "../contract/failure.ts";
import type { Metrics } from "../contract/mesh-telemetry.ts";

interface Source {
  cpus: typeof cpus;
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
function snapshot(source: Source) {
  const list = source.cpus();
  let idle = 0,
    total = 0;
  for (const { times } of list) {
    idle += times.idle;
    for (const n of [
      times.idle,
      times.user,
      times.nice,
      times.sys,
      source.platform === "win32" ? 0 : times.irq,
    ]) {
      if (!Number.isSafeInteger(n) || n < 0) unavailable();
      total += n;
    }
  }
  if (!Number.isSafeInteger(total) || total <= 0) unavailable();
  return { idle, total, count: list.length };
}
export async function sampleMeshTelemetry(
  path: string,
  signal: AbortSignal,
  source: Source = {
    cpus,
    platform: process.platform,
    availableMemory: () => process.availableMemory(),
    disk: (p) => statfs(p, { bigint: true }),
  },
): Promise<Metrics> {
  try {
    signal.throwIfAborted();
    const a = snapshot(source);
    await delay(250, undefined, { signal });
    const b = snapshot(source);
    const total = b.total - a.total,
      idle = b.idle - a.idle;
    const free = source.availableMemory();
    const { bavail, bsize, blocks } = await source.disk(path);
    signal.throwIfAborted();
    if (
      a.count !== b.count ||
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
      cpuPressurePct: Math.round((100 * (total - idle)) / total),
      freeMemoryMb: Math.floor(free / 1048576),
      freeDiskMb,
    };
  } catch {
    signal.throwIfAborted();
    return unavailable();
  }
}
