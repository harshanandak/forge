import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { selectSourceFiles } from "./source-selection.ts";

// Parallel files overlap on the runner while serial files run alone, so a serial
// file costs more shard wall time than its own duration. Across 72 Windows job
// records, wall time fit about 20 s + parallel sum / 2.5 + serial sum.
export const SERIAL_WEIGHT = 2.5;

const firstShardPackSmokeMs: Partial<Record<NodeJS.Platform, number>> = {
  darwin: 256_000,
  linux: 204_000,
};

export const windowsAclProofFiles: ReadonlySet<string> = new Set([
  "hub/test/core/windows-security.test.ts",
  "hub/test/core/windows-security-malformed.test.ts",
]);

export function selectShardFiles(
  files: string[],
  platform: NodeJS.Platform,
): string[] {
  return platform === "win32"
    ? files.filter((file) => !windowsAclProofFiles.has(file))
    : files;
}

// Timings are whole-file milliseconds; unmeasured files get one second.
export function assignShards(
  files: string[],
  timings: Record<string, number>,
  count: number,
  serial: ReadonlySet<string> = new Set(),
  firstShardFixedMs = 0,
): string[][] {
  const shards = Array.from({ length: count }, () => [] as string[]);
  const loads = shards.map((_, index) =>
    index === 0 ? firstShardFixedMs * SERIAL_WEIGHT : 0,
  );
  const weight = (file: string) =>
    (timings[file] ?? 1000) * (serial.has(file) ? SERIAL_WEIGHT : 1);
  for (const file of files.toSorted(
    (a, b) => weight(b) - weight(a) || a.localeCompare(b),
  )) {
    const index = loads.indexOf(Math.min(...loads));
    shards[index]!.push(file);
    loads[index]! += weight(file);
  }
  return shards;
}

export function discoverSourceFiles(): string[] {
  return [
    ...new Bun.Glob("{test,src}/**/*.test.ts").scanSync("."),
    ...new Bun.Glob("hub/test/**/*.test.ts").scanSync("."),
  ]
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => !file.endsWith("/packed.integration.test.ts"));
}

export function requireShardFiles(files: string[], shard: string): string[] {
  if (files.length === 0)
    throw new Error(`No source tests selected for shard ${shard}`);
  return files;
}

if (import.meta.main) {
  const [suite, shard, ...options] = process.argv.slice(2);
  const mode = options.includes("--list") ? "--list" : undefined;
  const [index, count] = (shard ?? "").split("/").map(Number);
  if (
    !/^test:(unit|integration)$/.test(suite ?? "") ||
    !index ||
    !count ||
    index > count
  )
    throw new Error("expected suite and shard index/count");
  const { files: timings } = JSON.parse(
    readFileSync("test/timings.json", "utf8"),
  ) as { files: Record<string, number> };
  const files = discoverSourceFiles();
  const selectedFiles = selectShardFiles(
    selectSourceFiles(files, options.includes("--node26") ? "26" : "24"),
    process.platform,
  );
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8")) as {
    scripts: Record<string, string>;
  };
  const testPaths = /(?:hub\/)?test\/\S+\.test\.ts/g;
  // The integration script names its serial files; one assignment serves both suites.
  const serialWeights = new Set(
    scripts["test:integration"]!.split(" && ").flatMap(
      (command) => command.match(testPaths) ?? [],
    ),
  );
  if (process.platform === "win32")
    serialWeights.add("test/tools/lane-evidence-consumer.integration.test.ts");
  const assigned = requireShardFiles(
    assignShards(
      selectedFiles,
      timings,
      count,
      serialWeights,
      firstShardPackSmokeMs[process.platform],
    )[index - 1]!,
    shard!,
  );
  console.log(
    `Source selection: ${selectedFiles.length}/${files.length} files, shard ${shard}`,
  );
  const run = (args: string[]) => {
    const result = spawnSync(process.execPath, args, { stdio: "inherit" });
    if (result.status !== 0) process.exit(result.status ?? 1);
  };
  // Parse the existing scripts so phase exclusions and serial membership stay authoritative.
  for (const command of scripts[suite!]!.split(" && ")) {
    if (command === "bun run build") {
      if (mode !== "--list") run(["run", "build"]);
      continue;
    }
    const ignore = /--path-ignore-patterns '([^']+)'/.exec(command);
    const glob = ignore ? new Bun.Glob(ignore[1]!) : undefined;
    const explicit = command.match(testPaths);
    const selected = assigned.filter((file) =>
      explicit
        ? explicit.includes(file)
        : !glob?.match(file) &&
          (suite === "test:unit" || file.endsWith(".integration.test.ts")),
    );
    if (mode === "--list") console.log(JSON.stringify(selected));
    else if (selected.length)
      run([
        "test",
        ...command
          .match(/--parallel|--timeout \d+/g)!
          .flatMap((arg) => arg.split(" ")),
        ...(process.env.CI_TIMINGS
          ? [`--timings=${process.env.CI_TIMINGS}`, "--update-timings"]
          : []),
        ...selected.map((file) => `./${file}`),
      ]);
  }
}
