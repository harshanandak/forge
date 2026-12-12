import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const forgeBin = join(repoRoot, "dist", "bin", "forge.js");
if (!existsSync(forgeBin)) {
  console.error(
    "built CLI not found at dist/bin/forge.js; run `bun run build` in the Forge checkout first",
  );
  process.exit(1);
}

const sensitiveRoots = [repoRoot, tmpdir()];
function redact(text) {
  let out = String(text);
  const variants = sensitiveRoots
    .flatMap((rootPath) => [
      rootPath,
      rootPath.split("\\").join("/"),
      rootPath.split("/").join("\\"),
    ])
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  for (const variant of variants) out = out.split(variant).join("<path>");
  return out
    .split("\n")
    .filter((line) => !/^\s+at\s+\S/.test(line))
    .join("\n");
}

const npmCli = join(
  dirname(process.execPath),
  "node_modules",
  "npm",
  "bin",
  "npm-cli.js",
);
const npmCommand = existsSync(npmCli) ? [process.execPath, npmCli] : ["npm"];

let work = "";
let demo = "";
let env = {};

function run(label, command, args, cwd) {
  console.log(`$ ${redact(label)}`);
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    windowsHide: true,
    timeout: 120_000,
  });
  const output = redact(`${result.stdout ?? ""}${result.stderr ?? ""}`).trim();
  if (output) console.log(output);
  if (result.error || result.status !== 0)
    throw new Error(
      `${label} failed (${redact(result.error?.message ?? `exit ${result.status}`)})`,
    );
  return output;
}

function forge(args) {
  const output = run(
    `forge ${args.join(" ")}`,
    process.execPath,
    [forgeBin, ...args],
    demo,
  );
  const envelope = JSON.parse(output);
  if (!envelope.ok)
    throw new Error(
      `forge ${args.join(" ")} refused: ${redact(envelope.error?.message ?? "FAIL")}`,
    );
  return envelope;
}

function npm(args) {
  return run(
    `npm ${args.join(" ")}`,
    npmCommand[0],
    [...npmCommand.slice(1), ...args],
    demo,
  );
}

try {
  work = mkdtempSync(join(tmpdir(), "forge-first-run-demo-"));
  sensitiveRoots.push(work);
  const home = join(work, "home");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(home, 0o700);
  const deviceRoot = join(home, ".forge");
  demo = join(work, "demo");
  mkdirSync(demo, { recursive: true });
  env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    FORGE_HOME: deviceRoot,
    FORGE_DEVICE_ROOT: deviceRoot,
    FORGE_SESSION: "first-run-demo",
    GIT_CONFIG_NOSYSTEM: "1",
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_cache: join(home, ".npm"),
  };
  console.log(`forge first-run demo in ${redact(work)}`);
  run("git init", "git", ["init", "--quiet"], demo);
  npm(["init", "-y"]);
  npm(["pkg", "set", "scripts.test=node --version"]);
  npm([
    "install",
    "--package-lock-only",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
  ]);
  run("git add", "git", ["add", "package.json", "package-lock.json"], demo);
  run(
    "git commit",
    "git",
    [
      "-c",
      "user.name=Example",
      "-c",
      "user.email=example@example.com",
      "commit",
      "--quiet",
      "-m",
      "Initialize demo",
    ],
    demo,
  );
  forge(["template", "import", "delivery"]);
  const created = forge([
    "issue",
    "create",
    "--title",
    "First task",
    "--kind",
    "task",
  ]);
  const issueId = created.result.id;
  console.log(`issue id (result.id): ${issueId}`);
  forge(["issue", "claim", issueId]);
  forge(["issue", "comment", "--body", "Implementation started.", issueId]);
  const check = forge(["check", "run"]);
  console.log(
    `check receipt (result.id): ${check.result.id} status ${check.result.status}`,
  );
  if (check.result.status !== "PASS")
    throw new Error(`check run did not PASS: ${check.result.status}`);
  forge([
    "issue",
    "close",
    issueId,
    "--without-receipt",
    "Demo done; no pull request in this throwaway repository.",
  ]);
  const shown = forge(["issue", "show", issueId]);
  if (shown.result.status !== "closed")
    throw new Error(`expected closed issue, got ${shown.result.status}`);
  console.log(`first-run demo complete: ${issueId} closed after a PASS check`);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`error: ${redact(message)}`);
  process.exitCode = 1;
} finally {
  if (work) {
    if (process.env.FORGE_FIRST_RUN_DEMO_KEEP === "1") {
      console.log(`kept demo work directory: ${basename(work)}`);
    } else {
      rmSync(work, { recursive: true, force: true });
    }
  }
}
