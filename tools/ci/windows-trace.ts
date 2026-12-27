import { execFile, spawn } from "node:child_process";
import { appendFileSync, renameSync } from "node:fs";
import { promisify } from "node:util";
import { mergeCounterLog, topIo } from "./read-trace.ts";

const [mode, trace = `${process.env.RUNNER_TEMP}/windows-trace.jsonl`] =
  import.meta.main ? process.argv.slice(2) : [];
const names = ["bun", "node", "powershell", "pwsh", "git", "cmd", "conhost"];
const system = `${process.env.SystemRoot ?? "C:/Windows"}/System32/`;
const read = (suffix: string) =>
  Bun.file(trace + suffix)
    .text()
    .catch(() => null);
const processPattern = new RegExp(
  `^"(${names.join("|")})\\.exe","(\\d+)"`,
  "gim",
);
try {
  if (mode === "start") {
    // No console or inherited pipe ties the sampler to the Actions step shell.
    Bun.spawn([process.execPath, import.meta.path, "sample", trace], {
      detached: true,
      windowsHide: true,
      stdio: ["ignore", "ignore", "ignore"],
    }).unref();
  } else if (mode === "stop") {
    let identity = await read(".pid");
    for (let n = 0; n < 30 && !identity; n++) {
      await Bun.sleep(100);
      identity = await read(".pid");
    }
    if (!identity) throw new Error("sampler never started");
    await Bun.write(trace + ".stop", identity);
    for (let n = 0; n < 30 && (await read(".done")) !== identity; n++)
      await Bun.sleep(100);
    if ((await read(".done")) !== identity)
      throw new Error("Sampler did not stop");
    const summary = await finishCounters(trace);
    console.log(`Runner trace: ${summary}`);
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `Windows sampler cost: ${summary}\n`,
      );
  } else if (mode === "sample") {
    const identity = JSON.stringify({
      pid: process.pid,
      started: performance.timeOrigin,
    });
    await Bun.write(trace + ".pid", identity);
    const stopCollector = startCollector(trace);
    const summary = {
      collectorFailure: undefined as CollectorFailure | undefined,
      samples: 0,
      maxGapMs: 0,
      at: "",
      maxProcessCounts: Object.fromEntries(
        names.map((n) => [n, null as number | null]),
      ),
      sampleDurationMs: { mean: 0, max: 0 },
      samplerCpuPercent: 0,
    };
    let previous: number | null = null,
      previousCpu = process.cpuUsage(),
      cpuTotal = 0;
    let processes: { name: string; pid: number }[] | null = null;
    let processesAt: number | null = null,
      processScanMs: number | null = null;
    let scanning = false;
    const began = performance.now();
    try {
      // Only this process can accept its PID AND start-time token; never signal a reused PID.
      while ((await read(".stop")) !== identity) {
        const at = performance.now(),
          timestamp = new Date().toISOString();
        const gapMs = previous === null ? null : at - previous;
        if ((summary.samples + 1) % 5 === 0 && !scanning) {
          scanning = true;
          const started = performance.now();
          execFile(
            system + "tasklist.exe",
            ["/fo", "csv", "/nh"],
            { encoding: "utf8", windowsHide: true, timeout: 1000 },
            (error, stdout) => {
              processes = error
                ? null
                : [...stdout.matchAll(processPattern)].map((m) => ({
                    name: m[1]!.toLowerCase(),
                    pid: Number(m[2]),
                  }));
              processesAt = error ? null : performance.now();
              processScanMs = performance.now() - started;
              scanning = false;
            },
          );
        }
        const processCounts = Object.fromEntries(
          names.map((n) => [
            n,
            processes?.filter((p) => p.name === n).length ?? null,
          ]),
        );
        const usage = process.cpuUsage(previousCpu);
        const samplerCpuMs = (usage.user + usage.system) / 1000;
        previousCpu = process.cpuUsage();
        cpuTotal += samplerCpuMs;
        const sampleDurationMs = performance.now() - at;
        const row = {
          timestamp,
          gapMs,
          processes,
          processesAgeMs: processesAt === null ? null : at - processesAt,
          processScanMs,
          processCounts,
          samplerCpuMs,
          sampleDurationMs,
        };
        appendFileSync(trace, JSON.stringify(row) + "\n");
        processScanMs = null;
        summary.samples++;
        if (summary.samples === 1 || (gapMs ?? 0) > summary.maxGapMs) {
          summary.maxGapMs = gapMs ?? 0;
          summary.at = timestamp;
        }
        for (const n of names)
          if (processCounts[n] != null)
            summary.maxProcessCounts[n] = Math.max(
              summary.maxProcessCounts[n] ?? 0,
              processCounts[n],
            );
        summary.sampleDurationMs.mean +=
          (sampleDurationMs - summary.sampleDurationMs.mean) / summary.samples;
        summary.sampleDurationMs.max = Math.max(
          summary.sampleDurationMs.max,
          sampleDurationMs,
        );
        previous = at;
        await Bun.sleep(Math.max(1, 1000 - (performance.now() - at)));
      }
    } finally {
      summary.collectorFailure = await stopCollector();
    }
    summary.samplerCpuPercent =
      (100 * cpuTotal) / Math.max(1, performance.now() - began);
    await Bun.write(trace + ".summary", JSON.stringify(summary));
    await Bun.write(trace + ".done", identity);
  }
} catch (error) {
  try {
    const { name, message } =
      error instanceof Error ? error : new Error(String(error));
    appendFileSync(trace + ".error", JSON.stringify({ name, message }) + "\n");
  } catch {
    // A full or unwritable temp directory must stay nonfatal.
  }
  console.log("Runner trace: no trace (sampler unavailable or failed)");
}

type CollectorFailure = "spawn-error" | "early-exit";

interface Collector {
  once(event: "exit" | "close" | "error", listener: () => void): void;
  kill(): boolean;
}

export function startCollector(
  trace: string,
  launch: (
    file: string,
    args: string[],
    options: { windowsHide: boolean; stdio: "ignore" },
  ) => Collector = spawn,
): () => Promise<CollectorFailure | undefined> {
  let counter: Collector;
  try {
    counter = launch(
      system + "typeperf.exe",
      [
        "\\Processor(_Total)\\% Processor Time",
        "\\Memory\\Available MBytes",
        "\\PhysicalDisk(_Total)\\% Disk Time",
        "\\PhysicalDisk(_Total)\\Avg. Disk Queue Length",
        "\\PhysicalDisk(*)\\Disk Write Bytes/sec",
        ...["System", "svchost*", "_Total"].map(
          (name) => `\\Process(${name})\\IO Write Bytes/sec`,
        ),
        ...["Avg. Disk sec/Read", "Avg. Disk sec/Write", "Disk Bytes/sec"].map(
          (c) => `\\LogicalDisk(*)\\${c}`,
        ),
        ...["IO Data Bytes/sec", "% Processor Time", "ID Process"].map(
          (c) => `\\Process(*)\\${c}`,
        ),
        "-f",
        "BIN",
        "-o",
        trace + ".blg",
        "-y",
        "-si",
        "1",
      ],
      { windowsHide: true, stdio: "ignore" },
    );
  } catch {
    return () => Promise.resolve("spawn-error");
  }
  let stopping = false;
  let failure: CollectorFailure | undefined;
  const closed = new Promise<void>((resolve) => {
    const exited = () => {
      if (!stopping) failure ??= "early-exit";
    };
    counter.once("exit", exited);
    counter.once("close", () => {
      exited();
      resolve();
    });
    counter.once("error", () => {
      if (!stopping) failure ??= "spawn-error";
      resolve();
    });
  });
  return async () => {
    stopping = true;
    if (!failure) counter.kill();
    await closed;
    return failure;
  };
}

async function relog(trace: string) {
  await promisify(execFile)(
    system + "relog.exe",
    [trace + ".blg", "-f", "CSV", "-o", trace + ".csv", "-y"],
    { windowsHide: true, timeout: 30000 },
  );
  const bytes = Buffer.from(await Bun.file(trace + ".csv").arrayBuffer());
  return bytes.toString(
    bytes[0] === 255 && bytes[1] === 254 ? "utf16le" : "utf8",
  );
}

function hasCounters(line: string) {
  const row = JSON.parse(line) as Record<string, unknown> & {
    performanceCounters: Record<string, number | null> | null;
  };
  return [
    row.cpuPercent,
    row.availableMemoryMB,
    row.diskTimePercent,
    row.diskQueueLength,
    ...Object.values(row.performanceCounters ?? {}),
  ].some((value) => typeof value === "number");
}

export async function finishCounters(trace: string, convert = relog) {
  const conversionStarted = performance.now();
  const summary = (await Bun.file(trace + ".summary").json()) as Record<
    string,
    unknown
  >;
  const csv =
    summary.collectorFailure === "spawn-error" || summary.samples === 0
      ? null
      : await convert(trace).catch(() => null);
  const converted =
    csv === null ? null : mergeCounterLog(await Bun.file(trace).text(), csv);
  const lines = converted?.jsonl.split("\n").filter(Boolean) ?? [];
  if (!lines.some(hasCounters))
    summary.collectorFailure ??= "no-usable-counters";
  if (converted) {
    await Bun.write(trace + ".converted", converted.jsonl);
    renameSync(trace + ".converted", trace);
  }
  const result = JSON.stringify({
    ...summary,
    collectorCpuPercent: converted?.collectorCpuPercent ?? null,
    counterSamples: converted?.samples ?? 0,
    topIo: topIo(lines),
    conversionMs: performance.now() - conversionStarted,
  });
  await Bun.write(trace + ".summary", result);
  return result;
}
