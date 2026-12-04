import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, parse } from "node:path";
import { performance } from "node:perf_hooks";

const {
  USERPROFILE,
  RUNNER_TEMP,
  SystemRoot,
  GITHUB_REF_NAME,
  GITHUB_STEP_SUMMARY,
} = process.env;
if (!USERPROFILE || !RUNNER_TEMP || !SystemRoot || !GITHUB_STEP_SUMMARY) {
  throw new Error("Expected a hosted Windows runner");
}

const trials = 60;
const locations = [
  { name: "profile", root: join(USERPROFILE, "forge-ci-tmp") },
  { name: "runner-temp", root: RUNNER_TEMP },
];
const powershell = join(
  SystemRoot,
  "System32/WindowsPowerShell/v1.0/powershell.exe",
);
const operations = ["git init", "git commit", "powershell", "node", "bun"];
const samples: {
  location: string;
  trial: number;
  operation: string;
  ms: number;
  status: number | null;
  error?: string;
}[] = [];

console.log(
  `Runner image ${process.env.ImageOS} ${process.env.ImageVersion}; spawn parent Bun ${process.versions.bun}; ` +
    locations
      .map(({ name, root }) => `${name}: ${parse(root).root.slice(0, 2)}`)
      .join(", "),
);
for (const { root } of locations) mkdirSync(root, { recursive: true });

const firstLocation = GITHUB_REF_NAME?.endsWith("-2") ? 1 : 0;
for (let trial = 0; trial < trials; trial++) {
  const ordered =
    (trial + firstLocation) % 2 === 0 ? locations : [...locations].reverse();
  for (const { name, root } of ordered) {
    const cwd = mkdtempSync(join(root, "forge-affected-runner-"));
    const options = {
      cwd,
      env: { ...process.env, TEMP: root, TMP: root },
      stdio: "pipe",
      windowsHide: true,
    } as const;
    function run(file: string, args: string[], operation?: string) {
      const start = performance.now();
      const result = spawnSync(file, args, options);
      const ms = Number((performance.now() - start).toFixed(3));
      if (operation) {
        const sample = {
          location: name,
          trial: trial + 1,
          operation,
          ms,
          status: result.status,
          error: result.error?.code,
        };
        samples.push(sample);
        console.log(`SPAWN_SAMPLE ${JSON.stringify(sample)}`);
      } else if (result.error || result.status !== 0) {
        throw new Error(`${name}: fixture setup failed at ${args[0]}`);
      }
      return !result.error && result.status === 0;
    }
    try {
      for (let file = 0; file < 9; file++) {
        writeFileSync(join(cwd, `fixture-${file}.txt`), "fixture\n");
      }
      if (run("git", ["init"], "git init")) {
        run("git", ["add", "."]);
        run(
          "git",
          [
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "-m",
            "fixture",
          ],
          "git commit",
        );
      }
      run(powershell, ["-NoProfile", "-Command", "exit"], "powershell");
      run("node", ["-e", "0"], "node");
      run(process.execPath, ["-e", "0"], "bun");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }
}

const report = [
  "| TEMP/TMP | Spawn | n | Median ms | p95 ms | Max ms | ≥5000 ms | Failed |",
  "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
];
for (const { name } of locations) {
  for (const operation of operations) {
    const group = samples.filter(
      (sample) => sample.location === name && sample.operation === operation,
    );
    const times = group.map(({ ms }) => ms).sort((a, b) => a - b);
    const middle = Math.floor(times.length / 2);
    const median =
      (times[middle]! + times[Math.floor((times.length - 1) / 2)]!) / 2;
    const p95 = times[Math.ceil(times.length * 0.95) - 1]!;
    const slow = times.filter((ms) => ms >= 5000).length;
    const failed = group.filter(
      ({ status, error }) => status !== 0 || error,
    ).length;
    report.push(
      `| ${name} | ${operation} | ${times.length} | ${median.toFixed(1)} | ${p95.toFixed(1)} | ${times.at(-1)} | ${slow} | ${failed} |`,
    );
  }
}
appendFileSync(GITHUB_STEP_SUMMARY, `${report.join("\n")}\n`);
if (
  samples.length !== trials * locations.length * operations.length ||
  samples.some(({ status, error }) => status !== 0 || error)
) {
  process.exitCode = 1;
}
