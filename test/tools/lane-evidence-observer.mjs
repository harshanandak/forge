import cp from "node:child_process";
import { appendFileSync } from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";

const log = process.env.FORGE_EVIDENCE_OBSERVER_LOG;
const revParse = ["rev-parse", "--path-format=absolute"];
const cloneDirs = ["--absolute-git-dir", "--git-common-dir"];
const linkedDirs = ["--show-toplevel", "--git-dir", "--git-common-dir"];
const discovery = [
  ["config", "--get", "remote.origin.url"],
  [...revParse, ...linkedDirs],
  ["-C", process.cwd(), ...revParse, ...cloneDirs],
].map((args) => JSON.stringify(args));

function observe(file, args) {
  const exe = basename(file)
    .toLowerCase()
    .replace(/\.(exe|cmd)$/, "");
  if (exe === "git" && discovery.includes(JSON.stringify(args))) return;
  const [, pid] = args;
  if (
    file === "/bin/ps" &&
    /^[1-9][0-9]*$/.test(pid) &&
    JSON.stringify(args) === JSON.stringify(["-p", pid, "-o", "lstart="])
  )
    return;
  appendFileSync(log, exe + "\n");
}

const prototype = cp.ChildProcess.prototype;
const spawn = prototype.spawn;
prototype.spawn = function (options) {
  observe(options.file, options.args.slice(1));
  return spawn.call(this, options);
};
for (const method of ["spawnSync", "execFileSync", "execSync"]) {
  const launch = cp[method];
  cp[method] = function (file, args, ...rest) {
    observe(
      method === "execSync" ? "shell" : file,
      Array.isArray(args) ? args : [],
    );
    return launch.call(this, file, args, ...rest);
  };
}
syncBuiltinESMExports();

if (process.platform === "win32") {
  globalThis[Symbol.for("forge.test.evidence-observer")] = observe;
  registerHooks({
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      if (!url.endsWith("/adapters/process/windows-launch.js")) return loaded;
      const source = Buffer.from(loaded.source).toString();
      const exported = "export function launchInJob(";
      if (!source.includes(exported))
        throw new Error("Missing native launch boundary");
      const boundary = source.replace(exported, "function launchInJob(");
      return {
        ...loaded,
        source:
          boundary +
          `
export function observedLaunch(plan, ...rest) {
  globalThis[Symbol.for("forge.test.evidence-observer")](plan.file, plan.args);
  return launchInJob(plan, ...rest);
}
export { observedLaunch as launchInJob };
`,
      };
    },
  });
}

if (process.env.FORGE_EVIDENCE_OBSERVER_PROBE === "1") {
  const { runProcess } = await import("../../dist/src/adapters/process/run.js");
  const result = await runProcess(
    process.execPath,
    ["--version"],
    {
      cwd: process.cwd(),
      env: process.env,
      timeoutMs: 5_000,
      maxOutputBytes: 1_024,
    },
    process.platform,
  );
  if (
    result.exitCode !== 0 ||
    cp.spawnSync(process.execPath, ["--version"]).status !== 0
  )
    throw new Error("Arbitrary launch probe failed");
}
