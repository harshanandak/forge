import { Database } from "bun:sqlite";
import { spawn, type SpawnOptions } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { projectTemp } from "../support/project-temp.ts";

export const windows = process.platform === "win32";
export const nodePath = realpathSync(Bun.which("node")!);
const script = resolve("tools/internal-release/forge-next.mjs");

export type Reply = { code: number | null; out: string; err: string };

export function execute(
  command: string,
  args: string[],
  options: SpawnOptions,
): Promise<Reply> {
  const child = spawn(command, args, {
    windowsHide: true,
    timeout: 170_000,
    ...options,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk) => (out += String(chunk)));
  child.stderr.on("data", (chunk) => (err += String(chunk)));
  return new Promise((done, failed) => {
    child.on("error", failed);
    child.on("close", (code) => done({ code, out, err }));
  });
}

export const digest = (file: string): string =>
  createHash("sha256").update(readFileSync(file)).digest("hex");

export function fixture() {
  const work = realpathSync(mkdtempSync(join(projectTemp(), "forge-next-")));
  const home = join(work, "it's 100% a home & more!");
  const root = join(home, "installed builds");
  const bin = join(home, "bin folder");
  const caller = join(home, "caller's folder");
  for (const folder of [root, bin, caller])
    mkdirSync(folder, { recursive: true, mode: 0o700 });
  const system = windows
    ? [`${process.env.SystemRoot}\\System32`]
    : ["/usr/bin", "/bin"];
  const env: NodeJS.ProcessEnv = {
    SystemRoot: process.env.SystemRoot,
    ComSpec: process.env.ComSpec,
    PATHEXT: process.env.PATHEXT,
    TEMP: work,
    TMP: work,
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    FORGE_HOME: join(home, "forge"),
    FORGE_DEVICE_ROOT: join(home, "device"),
    npm_config_cache: join(work, "npm-cache"),
    PATH: [bin, dirname(nodePath), ...system].join(delimiter),
  };
  const installer = (args: string[], preload: string[] = []) =>
    execute(nodePath, [...preload, script, ...args, "--root", root], {
      cwd: caller,
      env,
    });
  return {
    work,
    root,
    bin,
    caller,
    env,
    installer,
    install: (tgz: string, preload?: string[], place = ["--bin", bin]) =>
      installer(["install", tgz, "--sha256", digest(tgz), ...place], preload),
    async status() {
      const reply = await installer(["status", "--json"]);
      return { code: reply.code, ...JSON.parse(reply.out) } as {
        code: number;
        active: string | null;
        previous: string | null;
        version: string;
        sha256: string;
        changed: string[] | null;
        launchers: { path: string; runs: string }[];
      };
    },
    forge(args: string[], change: NodeJS.ProcessEnv = {}): Promise<Reply> {
      const options = { cwd: caller, env: { ...env, ...change } };
      if (!windows) return execute(join(bin, "forge-next"), args, options);
      const line = ["forge-next", ...args.map((arg) => `"${arg}"`)].join(" ");
      return execute(env.ComSpec!, ["/d", "/s", "/c", `"${line}"`], {
        ...options,
        windowsVerbatimArguments: true,
      });
    },
    store(run: string[], name = "records.sqlite"): string {
      mkdirSync(env.FORGE_DEVICE_ROOT!, { recursive: true });
      const file = join(env.FORGE_DEVICE_ROOT!, name);
      using db = new Database(file);
      db.run("CREATE TABLE IF NOT EXISTS state_migrations (id TEXT)");
      db.run("CREATE TABLE IF NOT EXISTS state_events (sequence INTEGER)");
      for (const sql of run) db.run(sql);
      return file;
    },
    handWritten(says = "hand-written") {
      writeFileSync(join(bin, "forge-next"), `#!/bin/sh\necho ${says} "$@"\n`, {
        mode: 0o755,
      });
      if (windows)
        writeFileSync(
          join(bin, "forge-next.cmd"),
          `@echo off\r\necho ${says} %*\r\n`,
        );
    },
    async pack(
      version: string,
      body = "",
      says = version,
      upgrades = ["001"],
    ): Promise<string> {
      const source = mkdtempSync(join(work, "package-"));
      mkdirSync(join(source, "dist/bin"), { recursive: true });
      writeFileSync(
        join(source, "package.json"),
        JSON.stringify({
          name: "@southbrick/forge",
          version,
          type: "module",
          files: ["dist"],
          scripts: { postinstall: "node -e process.exit(9)" },
        }),
      );
      writeFileSync(
        join(source, "dist/bin/forge.js"),
        `const args = process.argv.slice(2);
${body}
if (args[0] === "--version") console.log(JSON.stringify({ version: ${JSON.stringify(says)}, commit: "c", dirty: false }));
else if (args[0] === "exit") process.exitCode = Number(args[1]);
else if (args[0] === "wait") { process.on("SIGTERM", () => process.exit(42)); setInterval(() => {}, 1000); console.log("ready"); }
else console.log(JSON.stringify({ version: ${JSON.stringify(version)}, args, cwd: process.cwd() }));
`,
      );
      if (upgrades.length) {
        mkdirSync(join(source, "dist/src/core/state"), { recursive: true });
        writeFileSync(
          join(source, "dist/src/core/state/migrations.js"),
          `export const stateMigrations = ${JSON.stringify(upgrades.map((id) => ({ id })))};`,
        );
      }
      return packFolder(source, env);
    },
    [Symbol.dispose]: () =>
      rmSync(work, { recursive: true, force: true, maxRetries: 5 }),
  };
}

export async function packFolder(
  source: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const npm = windows
    ? [nodePath, join(dirname(nodePath), "node_modules/npm/bin/npm-cli.js")]
    : ["npm"];
  const packed = await execute(
    npm[0]!,
    [...npm.slice(1), "pack", "--ignore-scripts", "--silent"],
    { cwd: source, env },
  );
  if (packed.code !== 0) throw new Error(packed.err);
  return join(source, basename(packed.out.trim()));
}
