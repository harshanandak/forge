import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [repoArgument, roundsArgument = "40", parent] = process.argv.slice(2);
if (repoArgument === undefined)
  throw new Error("usage: warm-engine.mjs <repo> [rounds] [temp-parent]");
const rounds = Number(roundsArgument);
if (!Number.isInteger(rounds) || rounds < 1)
  throw new Error("rounds needs a positive integer");
const repo = resolve(repoArgument);
const forge = join(repo, "dist/bin/forge.js");
const temporary = mkdtempSync(join(parent ?? tmpdir(), "forge-warm-engine-"));
try {
  const project = join(temporary, "project");
  const device = join(temporary, "device");
  mkdirSync(join(project, ".forge"), { recursive: true });
  writeFileSync(
    join(project, ".forge/config.yaml"),
    "schemaVersion: forge.config/1\nblocks:\n  work:\n    source:\n      builtin: forge/work\n    enabled: true\n",
  );
  const env = { ...process.env, FORGE_DEVICE_ROOT: device };
  const runForge = (args) => {
    const ran = spawnSync(process.execPath, [forge, ...args], {
      cwd: project,
      env,
      encoding: "utf8",
    });
    if (ran.status !== 0)
      throw new Error(`forge ${args.join(" ")} failed: ${ran.stderr}${ran.stdout}`);
    return JSON.parse(ran.stdout);
  };
  const ids = [];
  for (let index = 1; index <= 20; index += 1) {
    const created = runForge([
      "issue",
      "create",
      "--input",
      JSON.stringify({ title: `bench ${index}` }),
      "--json",
    ]);
    ids.push(created.result.id);
  }
  await new Promise((resolve) => setTimeout(resolve, 2100));
  const { createForgeEngine } = await import(
    pathToFileURL(join(repo, "dist/src/assembly/engine.js")).href
  );
  const engine = createForgeEngine();
  try {
    const call = (argv) => engine.run({ argv, cwd: project, env });
    const operations = [
      ["issue show", ["issue", "show", ids[0], "--json"]],
      ["issue list", ["issue", "list", "--json"]],
      ["issue ready", ["issue", "ready", "--json"]],
    ];
    for (const [name, argv] of operations) {
      for (let warm = 0; warm < 5; warm += 1) {
        const reply = await call(argv);
        if (reply.kind !== "done" || reply.exitCode !== 0)
          throw new Error(`${name} warm-up failed: ${JSON.stringify(reply)}`);
      }
      const samples = [];
      for (let round = 0; round < rounds; round += 1) {
        const started = performance.now();
        const reply = await call(argv);
        const elapsed = performance.now() - started;
        if (reply.kind !== "done" || reply.exitCode !== 0)
          throw new Error(`${name} failed: ${JSON.stringify(reply)}`);
        samples.push(elapsed);
      }
      samples.sort((a, b) => a - b);
      const pick = (portion) =>
        samples[Math.min(samples.length - 1, Math.floor(portion * samples.length))];
      process.stdout.write(
        `${JSON.stringify({
          op: name,
          medianMs: pick(0.5),
          minMs: samples[0],
          p95Ms: pick(0.95),
          rounds,
        })}\n`,
      );
    }
  } finally {
    await engine.close();
  }
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
