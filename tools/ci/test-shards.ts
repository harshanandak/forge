import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { readSourceManifest, selectSourceFiles } from "./source-selection.ts";
import { inactiveSubsystemRoots } from "./subsystem-scope.ts";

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

const windowsSeparateIntegrationFiles: ReadonlySet<string> = new Set([
  "test/tools/lane-evidence-consumer.integration.test.ts",
  "test/tools/lane-evidence-gate.integration.test.ts",
  "test/tools/lane-evidence-reserve-fix.integration.test.ts",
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
  separate: ReadonlySet<string> = new Set(),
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
    const available =
      separate.has(file) && count >= separate.size
        ? loads.map((load, index) =>
            shards[index]!.some((assigned) => separate.has(assigned))
              ? Infinity
              : load,
          )
        : loads;
    const index = available.indexOf(Math.min(...available));
    shards[index]!.push(file);
    loads[index]! += weight(file);
  }
  return shards;
}

export function discoverSourceFiles(): string[] {
  return [
    ...new Bun.Glob("{test,src}/**/*.test.ts").scanSync("."),
    ...new Bun.Glob("{hub,field-reports}/test/**/*.test.ts").scanSync("."),
  ]
    .map((file) =>
      process.platform === "win32" ? file.replaceAll("\\", "/") : file,
    )
    .filter((file) => !file.endsWith("packed.integration.test.ts"));
}

export function requireShardFiles(files: string[], shard: string): string[] {
  if (files.length === 0)
    throw new Error(`No source tests selected for shard ${shard}`);
  return files;
}

const suites = ["test:unit", "test:integration"] as const;
const testPaths = /(?:hub\/)?test\/\S+\.test\.ts/g;
const buildCommand = "bun run build";

function parseOptions(args: string[]) {
  let manifest: string | undefined;
  let list = false;
  let scoped = false;
  let major = "24";
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--list") list = true;
    else if (arg === "--subsystem-scope") scoped = true;
    else if (arg === "--node26") major = "26";
    else if (arg === "--manifest" && manifest === undefined) {
      manifest = args[++index];
      if (!manifest || manifest.startsWith("--"))
        throw new Error("Expected a path after --manifest");
    } else throw new Error("Unknown or repeated source runner option");
  }
  return { manifest, list, major, scoped };
}

function sourcePhases(scripts: Record<string, string>) {
  return suites.flatMap((suite) =>
    scripts[suite]!.split(" && ").map((command) => {
      const ignore = /--path-ignore-patterns '([^']+)'/.exec(command);
      const glob = ignore ? new Bun.Glob(ignore[1]!) : undefined;
      const explicit = command.match(testPaths);
      const matches = (file: string) =>
        command !== buildCommand &&
        (explicit
          ? explicit.includes(file)
          : !glob?.match(file) &&
            (suite === "test:unit" || file.endsWith(".integration.test.ts")));
      return { suite, command, explicit, matches };
    }),
  );
}

if (import.meta.main) {
  const [suite, shard, ...options] = process.argv.slice(2);
  const { manifest, list, major, scoped } = parseOptions(options);
  const [index, count, extra] = (shard ?? "").split("/").map(Number);
  if (
    (suite !== "test:unit" && suite !== "test:integration") ||
    !index ||
    !count ||
    !Number.isSafeInteger(index) ||
    !Number.isSafeInteger(count) ||
    index < 1 ||
    index > count ||
    extra !== undefined
  )
    throw new Error("expected suite and shard index/count");
  const { files: timings } = JSON.parse(
    readFileSync("test/timings.json", "utf8"),
  ) as { files: Record<string, number> };
  const files = discoverSourceFiles();
  const selection =
    manifest === undefined
      ? undefined
      : await readSourceManifest(manifest, files);
  const eligible = selectShardFiles(
    selectSourceFiles(files, major),
    process.platform,
  );
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8")) as {
    scripts: Record<string, string>;
  };
  const phases = sourcePhases(scripts);
  const serial = new Set(
    phases.flatMap((phase) =>
      phase.suite === "test:integration" ? (phase.explicit ?? []) : [],
    ),
  );
  const affected = selection?.linuxMode === "affected";
  const inactive = scoped ? inactiveSubsystemRoots(process.env) : [];
  let selectedFiles = eligible.filter(
    (file) =>
      !inactive.some((root) => file === root || file.startsWith(root + "/")),
  );
  if (selection) {
    const requested = affected ? new Set(selection.tests) : undefined;
    selectedFiles = selectedFiles.filter((file) => {
      if (requested && !requested.has(file)) return false;
      const matching = phases.filter((phase) => phase.matches(file)).length;
      if (matching > 1)
        throw new Error(
          "Source manifest selects a file in multiple test phases",
        );
      if (matching === 0)
        throw new Error(
          `Source manifest test has no matching phase: ${JSON.stringify(file)}`,
        );
      return true;
    });
    if (selectedFiles.length === 0)
      throw new Error("Source manifest selects no runnable tests");
  }
  const assigned = assignShards(
    selectedFiles,
    timings,
    count,
    serial,
    firstShardPackSmokeMs[process.platform],
    process.platform === "win32" ? windowsSeparateIntegrationFiles : undefined,
  )[index - 1]!;
  if (!affected) requireShardFiles(assigned, shard!);
  console.log(
    `Source selection: ${selectedFiles.length}/${files.length} files, shard ${shard}`,
  );
  const run = (args: string[]) => {
    const result = spawnSync(process.execPath, args, { stdio: "inherit" });
    if (result.status !== 0) process.exit(result.status ?? 1);
  };
  for (const phase of phases) {
    if (phase.suite !== suite) continue;
    const { command, matches } = phase;
    if (command === buildCommand) {
      if (!list && assigned.length) run(["run", "build"]);
      continue;
    }
    const selected = assigned.filter(matches);
    if (list) console.log(JSON.stringify(selected));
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
