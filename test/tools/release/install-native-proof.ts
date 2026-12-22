import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { readCmdShimTarget } from "../../../bin/install-native.ts";
import { powerShellArgs } from "../../powershell.ts";
import { nativeTarget } from "../../../tools/release/native-packages.ts";
import { addPackedManifest } from "../../../tools/release/packed-manifest.ts";

type Result = {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
};
type Layout = {
  name: "global" | "local";
  installFolder: string;
  packageRoot: string;
  platformRoot: string;
  entries: Map<"sh" | "cmd" | "ps1", string>;
  cleanRoot: string;
};
type Registry = { port: number; close: () => Promise<void> };

const [key, platformTarball] = process.argv.slice(2);
if (!key || !platformTarball) {
  console.error("usage: install-native-proof.ts <target> <platform tarball>");
  process.exit(1);
}
const target = nativeTarget(key);
const isWindows = process.platform === "win32";
const ciWindowsOsDiskFlushCostTemp = "RUNNER_TEMP";
const work = mkdtempSync(
  join(
    (isWindows ? process.env[ciWindowsOsDiskFlushCostTemp] : undefined) ||
      tmpdir(),
    "forge-native-install-proof-",
  ),
);
const manifest = JSON.parse(
  readFileSync(join(process.cwd(), "package.json"), "utf8"),
) as { version: string };
const version = manifest.version;
const executable = isWindows ? "forge-native.exe" : "forge-native";

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(`install native proof: ${message}`);
}
function say(message: string): void {
  console.log(`install native proof: ${message}`);
}
function run(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = {},
  timeout = 30_000,
): Result {
  const result = spawnSync(command, args, {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout,
    windowsHide: true,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    ...(result.error ? { error: result.error } : {}),
  };
}
function runAsync(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeout: number,
): Promise<Result> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result: Result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => child.kill(), timeout);
    child.stdout?.on("data", (data: Buffer) => {
      stdout += data.toString();
    });
    child.stderr?.on("data", (data: Buffer) => {
      stderr += data.toString();
    });
    child.on("error", (error) =>
      finish({ status: null, stdout, stderr, error }),
    );
    child.on("close", (status) => finish({ status, stdout, stderr }));
  });
}
async function mustAsync(
  label: string,
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeout: number,
): Promise<Result> {
  const result = await runAsync(command, args, cwd, env, timeout);
  const code =
    result.error && "code" in result.error ? result.error.code : undefined;
  const detail =
    typeof code === "string"
      ? code
      : (result.status ?? `no exit status (limit ${timeout} ms)`);
  assert(
    !result.error && result.status === 0,
    `${label} failed with ${detail}`,
  );
  return result;
}

function nodeAndNpm(): { node: string; npm: string } {
  const node = Bun.which("node");
  assert(node, "node is missing");
  const candidates = [
    join(dirname(node), "node_modules", "npm", "bin", "npm-cli.js"),
    join(
      dirname(node),
      "..",
      "lib",
      "node_modules",
      "npm",
      "bin",
      "npm-cli.js",
    ),
  ];
  const npm = candidates.find((candidate) => existsSync(candidate));
  assert(npm, "npm-cli.js is missing");
  return { node, npm };
}
const { node, npm } = nodeAndNpm();
async function npmRun(
  label: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<Result> {
  return mustAsync(label, node, [npm, ...args], cwd, env, 120_000);
}
function npmEnv(port: number): NodeJS.ProcessEnv {
  return {
    npm_config_registry: `http://127.0.0.1:${port}/`,
    npm_config_cache: join(work, "npm-cache"),
    npm_config_update_notifier: "false",
    npm_config_audit: "false",
    npm_config_fund: "false",
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
  };
}

async function startRegistry(servePlatform: boolean): Promise<Registry> {
  const bytes = readFileSync(platformTarball!);
  const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  const server: Server = createServer((request, response) => {
    void serveRegistryRequest(request, response).catch(() => {
      response.writeHead(502);
      response.end("upstream unavailable");
    });
  });
  async function serveRegistryRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const parts = (request.url ?? "/")
      .split("?")[0]!
      .split("/")
      .filter(Boolean)
      .map((part) => decodeURIComponent(part));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const requestedPackage =
      parts.length === 1
        ? parts[0]
        : parts.length === 2
          ? `${parts[0]}/${parts[1]}`
          : undefined;
    const tarballPackage =
      parts.length >= 3 &&
      parts.at(-2) === "-" &&
      parts.at(-1) === "platform.tgz"
        ? parts.slice(0, -2).join("/")
        : undefined;
    if (servePlatform && requestedPackage === target.package) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          name: target.package,
          "dist-tags": { latest: version },
          versions: {
            [version]: {
              name: target.package,
              version,
              os: [target.os],
              cpu: [target.cpu],
              dist: {
                tarball: `http://127.0.0.1:${port}/${target.package}/-/platform.tgz`,
                integrity,
              },
            },
          },
        }),
      );
      return;
    }
    if (servePlatform && tarballPackage === target.package) {
      response.writeHead(200, { "content-type": "application/octet-stream" });
      response.end(bytes);
      return;
    }
    if (
      !servePlatform &&
      (requestedPackage === target.package || tarballPackage === target.package)
    ) {
      response.writeHead(404, { "content-type": "text/plain" });
      response.end("not found");
      return;
    }
    const upstream = await fetch(
      `https://registry.npmjs.org${request.url ?? "/"}`,
    );
    response.writeHead(upstream.status, {
      "content-type":
        upstream.headers.get("content-type") ?? "application/octet-stream",
    });
    response.end(Buffer.from(await upstream.arrayBuffer()));
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  assert(address && typeof address !== "string", "registry did not bind");
  return {
    port: address.port,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

function copyInto(source: string, destination: string): void {
  mkdirSync(dirname(destination), { recursive: true });
  cpSync(source, destination, { recursive: true });
}
async function packWorkflow(registry: NodeJS.ProcessEnv): Promise<string> {
  const copy = join(work, "workflow-copy");
  for (const path of [
    "dist",
    "templates",
    "examples/hello-block",
    "docs/writing-a-block.md",
    "LICENSE",
    "CREDITS",
    "README.md",
    "package.json",
  ])
    copyInto(join(process.cwd(), path), join(copy, path));
  addPackedManifest(join(copy, "package.json"));
  await npmRun(
    "pack @southbrick/forge",
    ["pack", "--ignore-scripts", "--pack-destination", work],
    copy,
    registry,
  );
  const tarball = join(work, `southbrick-forge-${version}.tgz`);
  assert(existsSync(tarball), "packed @southbrick/forge tarball is missing");
  say("packed @southbrick/forge with the packed manifest");
  return tarball;
}

function makeLayout(name: "global" | "local", folder: string): Layout {
  if (name === "global") {
    const modules = isWindows
      ? join(folder, "node_modules")
      : join(folder, "lib", "node_modules");
    const packageRoot = join(modules, "@southbrick", "forge");
    const entries = new Map<"sh" | "cmd" | "ps1", string>();
    if (isWindows) {
      entries.set("sh", join(folder, "forge"));
      entries.set("cmd", join(folder, "forge.cmd"));
      entries.set("ps1", join(folder, "forge.ps1"));
    } else entries.set("sh", join(folder, "bin", "forge"));
    return {
      name,
      installFolder: folder,
      packageRoot,
      platformRoot: join(modules, target.package),
      entries,
      cleanRoot: folder,
    };
  }
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "package.json"),
    `${JSON.stringify({ name: "native-install-consumer", version: "0.0.0", private: true })}\n`,
  );
  const packageRoot = join(folder, "node_modules", "@southbrick", "forge");
  const entries = new Map<"sh" | "cmd" | "ps1", string>();
  const bin = join(folder, "node_modules", ".bin");
  entries.set("sh", join(bin, "forge"));
  if (isWindows) {
    entries.set("cmd", join(bin, "forge.cmd"));
    entries.set("ps1", join(bin, "forge.ps1"));
  }
  return {
    name,
    installFolder: folder,
    packageRoot,
    platformRoot: join(folder, "node_modules", target.package),
    entries,
    cleanRoot: join(folder, "node_modules"),
  };
}

async function installOne(
  layout: Layout,
  tarball: string,
  env: NodeJS.ProcessEnv,
  ignoreScripts: boolean,
): Promise<void> {
  const args =
    layout.name === "global"
      ? [
          "install",
          "-g",
          tarball,
          "--prefix",
          layout.installFolder,
          "--no-audit",
          "--no-fund",
        ]
      : ["install", tarball, "--no-audit", "--no-fund"];
  if (ignoreScripts) args.push("--ignore-scripts");
  await npmRun(`${layout.name} install`, args, layout.installFolder, env);
}

function extractTarget(entry: string, text: string): string | undefined {
  return readCmdShimTarget(entry, text);
}
function fastPathTarget(entry: string, text: string): string | undefined {
  const match = /[.]cmd$/.test(entry)
    ? /@IF EXIST "%~dp0([^"]+?)" GOTO forge_native/.exec(text)
    : /[.]ps1$/.test(entry)
      ? /[$]forge_native=Join-Path [$]forge_dir '([^']+)'/.exec(text)
      : /forge_native="[$]forge_dir\/([^"]+)"/.exec(text);
  return match?.[1];
}
function assertWindowsTarget(entry: string, packageRoot: string): void {
  const text = readFileSync(entry, "utf8");
  assert(
    text.includes("forge-native.exe"),
    `${entryKind(entry)} has no native fast path`,
  );
  const fastTarget = fastPathTarget(entry, text);
  assert(fastTarget, `${entryKind(entry)} fast path has no target`);
  const native = win32.resolve(packageRoot, "dist", "bin", "forge-native.exe");
  assert(
    win32.resolve(win32.dirname(entry), fastTarget).toLowerCase() ===
      native.toLowerCase(),
    `${entryKind(entry)} fast path does not reach the native binary`,
  );
  assert(existsSync(native), `${entryKind(entry)} native binary is missing`);
  if (entry.endsWith(".cmd"))
    assert(
      text.includes('exe" %*\r\n@EXIT /B %ERRORLEVEL%'),
      "cmd shim does not forward arguments and exit status",
    );
  else if (entry.endsWith(".ps1"))
    assert(
      text.includes("$input | & $forge_native $args") &&
        text.includes("exit $LASTEXITCODE"),
      "PowerShell shim does not forward input, arguments and exit status",
    );
  else
    assert(
      text.includes(
        'if [ -f "$forge_native" ]; then\n  exec "$forge_native" "$@"',
      ),
      "sh entry does not exec the native binary with every argument",
    );
  const target = extractTarget(entry, text);
  assert(target, `${entryKind(entry)} has no readable target`);
  assert(
    win32.resolve(win32.dirname(entry), target).toLowerCase() ===
      win32.resolve(packageRoot, "dist", "bin", "forge.js").toLowerCase(),
    `${entryKind(entry)} does not read inside @southbrick/forge`,
  );
}
function entryKind(entry: string): string {
  return entry.endsWith(".cmd")
    ? "cmd shim"
    : entry.endsWith(".ps1")
      ? "PowerShell shim"
      : "sh entry";
}
function assertNativeEntry(layout: Layout): void {
  for (const entry of layout.entries.values()) {
    assert(existsSync(entry), `${layout.name} ${entryKind(entry)} is missing`);
    if (isWindows) assertWindowsTarget(entry, layout.packageRoot);
    else {
      assert(
        lstatSync(entry).isSymbolicLink(),
        `${layout.name} entry is not a symlink`,
      );
      assert(
        realpathSync(entry) ===
          realpathSync(join(layout.packageRoot, "dist", "bin", executable)),
        `${layout.name} entry does not reach the native binary`,
      );
    }
  }
  if (!isWindows) say(`${layout.name} entry reaches the native binary`);
}
function assertWindowsNativeBranch(layout: Layout): void {
  if (!isWindows) return;
  const binary = join(layout.packageRoot, "dist", "bin", executable);
  const aside = join(dirname(binary), `.forge-native-proof-${process.pid}`);
  renameSync(binary, aside);
  try {
    copyFileSync(node, binary);
    const nodeVersion = run(node, ["--version"], layout.installFolder).stdout;
    for (const shell of ["cmd", "ps1", "sh"] as const) {
      const result = invoke(layout, shell, ["--version"]);
      assert(
        !result.error && result.status === 0,
        `${layout.name} ${shell} native branch failed with status ${result.status}`,
      );
      assert(
        result.stdout.trim() === nodeVersion.trim() &&
          result.stdout.trim() !== version,
        `${layout.name} ${shell} did not run the native branch`,
      );
    }
    say(`${layout.name} entry reaches the native binary`);
  } finally {
    rmSync(binary, { force: true });
    renameSync(aside, binary);
  }
}
function assertNodeEntry(layout: Layout): void {
  for (const entry of layout.entries.values()) {
    assert(existsSync(entry), `${layout.name} fallback entry is missing`);
    if (isWindows) {
      const text = readFileSync(entry, "utf8");
      assert(
        !text.includes("forge-native.exe"),
        `${layout.name} entry was patched`,
      );
    } else {
      assert(
        realpathSync(entry) ===
          realpathSync(join(layout.packageRoot, "dist", "bin", "forge.js")),
        `${layout.name} fallback entry does not reach Node`,
      );
    }
  }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}
function msysPath(value: string): string {
  return value
    .replace(
      /^([A-Za-z]):[\\/]/,
      (_, drive: string) => `/${drive.toLowerCase()}/`,
    )
    .replaceAll("\\", "/");
}
function powerQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}
function driverFor(
  shell: "sh" | "cmd" | "ps1",
  entry: string,
  args: string[],
): { command: string; commandArgs: string[] } {
  const folder = join(work, "drivers");
  mkdirSync(folder, { recursive: true });
  const stamp = `${shell}-${Math.random().toString(36).slice(2)}`;
  if (shell === "cmd") {
    const file = join(folder, `${stamp}.cmd`);
    const line = `"${entry}" ${args.map((arg) => `"${arg}"`).join(" ")}`;
    writeFileSync(file, `@echo off\r\n${line}\r\n`);
    return { command: "cmd.exe", commandArgs: ["/d", "/s", "/c", file] };
  }
  if (shell === "ps1") {
    const commandLine = `& ${powerQuote(entry)} ${args.map(powerQuote).join(" ")}; exit $LASTEXITCODE`;
    return {
      command: "powershell.exe",
      commandArgs: powerShellArgs(commandLine),
    };
  }
  const file = join(folder, `${stamp}.sh`);
  const opened = isWindows ? msysPath(entry) : entry;
  writeFileSync(
    file,
    `${shellQuote(opened)} ${args.map(shellQuote).join(" ")}\n`,
  );
  chmodSync(file, 0o755);
  return {
    command: isWindows ? "bash" : "sh",
    commandArgs: [isWindows ? msysPath(file) : file],
  };
}
function invoke(
  layout: Layout,
  shell: "sh" | "cmd" | "ps1",
  args: string[],
): Result {
  const entry = layout.entries.get(shell);
  assert(entry, `${layout.name} has no ${shell} entry`);
  const driver = driverFor(shell, entry, args);
  return run(driver.command, driver.commandArgs, layout.installFolder, {
    FORGE_DAEMON: "0",
  });
}
function assertShells(layout: Layout): void {
  const shells = isWindows
    ? (["cmd", "ps1", "sh"] as const)
    : (["sh"] as const);
  for (const shell of shells) {
    const versionResult = invoke(layout, shell, ["--version"]);
    assert(
      !versionResult.error && versionResult.status === 0,
      `${layout.name} ${shell} version failed with status ${versionResult.status}`,
    );
    assert(
      versionResult.stdout.trim() === version,
      `${layout.name} ${shell} version output differs`,
    );
    const failure = invoke(layout, shell, [
      "definitely-not-a-command",
      "space arg",
    ]);
    const output = `${failure.stdout}\n${failure.stderr}`;
    assert(
      !failure.error && failure.status === 3,
      `${layout.name} ${shell} nonzero exit was ${failure.status}`,
    );
    assert(
      output.includes("definitely-not-a-command.space arg") &&
        !output.includes("definitely-not-a-command.space.arg"),
      `${layout.name} ${shell} did not preserve an argument with a space`,
    );
  }
  say(`${layout.name} shells pass version, spaced arguments and exit 3`);
}

function forgeNames(root: string): string[] {
  if (!existsSync(root)) return [];
  const found: string[] = [];
  const walk = (folder: string): void => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.name.startsWith("forge")) found.push(entry.name);
      if (entry.isDirectory() && entry.name !== ".bin")
        walk(join(folder, entry.name));
    }
  };
  walk(root);
  return found;
}
function assertUninstalled(layout: Layout): void {
  assert(
    !existsSync(layout.packageRoot),
    `${layout.name} package folder remains`,
  );
  assert(
    !existsSync(layout.platformRoot),
    `${layout.name} platform package remains`,
  );
  for (const entry of layout.entries.values())
    assert(!existsSync(entry), `${layout.name} command entry remains`);
  assert(
    forgeNames(layout.cleanRoot).length === 0,
    `${layout.name} uninstall left a Forge file behind`,
  );
  say(`${layout.name} uninstall leaves no Forge file behind`);
}

async function installSet(
  registry: Registry,
  workflowTarball: string,
): Promise<Layout[]> {
  const env = npmEnv(registry.port);
  const globalLayout = makeLayout("global", join(work, "main-global"));
  const localLayout = makeLayout("local", join(work, "main-local"));
  mkdirSync(globalLayout.installFolder, { recursive: true });
  await installOne(globalLayout, workflowTarball, env, false);
  await installOne(localLayout, workflowTarball, env, false);
  for (const layout of [globalLayout, localLayout]) {
    assertNativeEntry(layout);
    assertShells(layout);
    assertWindowsNativeBranch(layout);
    await installOne(layout, workflowTarball, env, false);
    assertNativeEntry(layout);
  }
  say("reinstall over the native entries works without force");
  await npmRun(
    "global uninstall",
    [
      "uninstall",
      "-g",
      "@southbrick/forge",
      "--prefix",
      globalLayout.installFolder,
    ],
    globalLayout.installFolder,
    env,
  );
  assertUninstalled(globalLayout);
  await npmRun(
    "local uninstall",
    ["uninstall", "@southbrick/forge"],
    localLayout.installFolder,
    env,
  );
  assertUninstalled(localLayout);
  return [globalLayout, localLayout];
}

async function negativeSet(
  registryServesPlatform: boolean,
  workflowTarball: string,
  ignoreScripts: boolean,
): Promise<void> {
  const registry = await startRegistry(registryServesPlatform);
  try {
    const env = npmEnv(registry.port);
    const label = ignoreScripts ? "ignore-scripts" : "missing-platform";
    const globalLayout = makeLayout("global", join(work, `${label}-global`));
    const localLayout = makeLayout("local", join(work, `${label}-local`));
    mkdirSync(globalLayout.installFolder, { recursive: true });
    await installOne(globalLayout, workflowTarball, env, ignoreScripts);
    await installOne(localLayout, workflowTarball, env, ignoreScripts);
    for (const layout of [globalLayout, localLayout]) {
      assertNodeEntry(layout);
      assert(
        !existsSync(join(layout.packageRoot, "dist", "bin", executable)),
        `${layout.name} native binary exists in the fallback install`,
      );
      assertShells(layout);
      if (!registryServesPlatform)
        assert(
          !existsSync(layout.platformRoot),
          `${layout.name} platform package is present`,
        );
    }
    say(
      ignoreScripts
        ? "--ignore-scripts leaves both entries on working Node"
        : "a missing platform package leaves both entries on working Node",
    );
  } finally {
    await registry.close();
  }
}

async function bunLocalProof(
  registry: Registry,
  workflowTarball: string,
): Promise<void> {
  if (!isWindows) return;
  const untrusted = join(work, "bun-untrusted");
  mkdirSync(untrusted, { recursive: true });
  writeFileSync(
    join(untrusted, "package.json"),
    `${JSON.stringify({ name: "native-bun-untrusted", version: "0.0.0", private: true })}\n`,
  );
  writeFileSync(
    join(untrusted, "bunfig.toml"),
    `[install]\nregistry = "http://127.0.0.1:${registry.port}/"\n`,
  );
  const env: NodeJS.ProcessEnv = {
    BUN_INSTALL_CACHE_DIR: join(work, "bun-cache"),
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
    FORGE_DAEMON: "0",
  };
  await mustAsync(
    "bun untrusted local install",
    process.execPath,
    ["add", workflowTarball],
    untrusted,
    env,
    120_000,
  );
  const untrustedBin = join(untrusted, "node_modules", ".bin");
  const untrustedExe = join(untrustedBin, "forge.exe");
  const untrustedBunx = join(untrustedBin, "forge.bunx");
  assert(existsSync(untrustedExe), "untrusted bun forge.exe is missing");
  assert(existsSync(untrustedBunx), "untrusted bun forge.bunx is missing");
  const untrustedBytes = readFileSync(untrustedBunx);
  assert(
    untrustedBytes.length >= 16 &&
      untrustedBytes.readUInt16LE(untrustedBytes.length - 2) >> 4 === 2739 &&
      (untrustedBytes.readUInt16LE(untrustedBytes.length - 2) & 0b0100) !== 0,
    "untrusted bun forge.bunx should stay on the stock shebang launcher",
  );
  assert(
    !existsSync(
      join(
        untrusted,
        "node_modules",
        "@southbrick",
        "forge",
        "dist",
        "bin",
        executable,
      ),
    ),
    "untrusted bun install should not activate the native binary",
  );
  const untrustedVersion = run(untrustedExe, ["--version"], untrusted, env);
  assert(
    !untrustedVersion.error &&
      untrustedVersion.status === 0 &&
      untrustedVersion.stdout.trim() === version,
    `untrusted bun forge.exe version failed with status ${untrustedVersion.status}`,
  );
  say("untrusted bun local install stays on working Node");
  rmSync(untrusted, { recursive: true, force: true });

  const folder = join(work, "bun-local");
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "package.json"),
    `${JSON.stringify({
      name: "native-bun-consumer",
      version: "0.0.0",
      private: true,
      trustedDependencies: ["@southbrick/forge"],
    })}\n`,
  );
  writeFileSync(
    join(folder, "bunfig.toml"),
    `[install]\nregistry = "http://127.0.0.1:${registry.port}/"\n`,
  );
  await mustAsync(
    "bun trusted local install",
    process.execPath,
    ["add", workflowTarball],
    folder,
    env,
    120_000,
  );
  const binDir = join(folder, "node_modules", ".bin");
  const bunExe = join(binDir, "forge.exe");
  const bunxFile = join(binDir, "forge.bunx");
  assert(existsSync(bunExe), "bun forge.exe is missing");
  assert(existsSync(bunxFile), "bun forge.bunx is missing");
  const packageRoot = join(folder, "node_modules", "@southbrick", "forge");
  const patchedBytes = readFileSync(bunxFile);
  assert(
    patchedBytes.length >= 8 &&
      patchedBytes.readUInt16LE(patchedBytes.length - 2) === 2739 << 4,
    "bun forge.bunx was not rewritten to a direct native target",
  );
  const target = patchedBytes
    .subarray(0, patchedBytes.length - 6)
    .toString("utf16le");
  const native = join(packageRoot, "dist", "bin", executable);
  assert(
    win32.resolve(join(folder, "node_modules"), target).toLowerCase() ===
      win32.resolve(native).toLowerCase(),
    "bun forge.bunx does not target the native binary",
  );
  const versionResult = run(bunExe, ["--version"], folder, env);
  assert(
    !versionResult.error &&
      versionResult.status === 0 &&
      versionResult.stdout.trim() === version,
    `bun forge.exe version failed with status ${versionResult.status}`,
  );
  const failure = run(
    bunExe,
    ["definitely-not-a-command", "space arg"],
    folder,
    env,
  );
  const output = `${failure.stdout}\n${failure.stderr}`;
  assert(
    !failure.error &&
      failure.status === 3 &&
      output.includes("definitely-not-a-command.space arg") &&
      !output.includes("definitely-not-a-command.space.arg"),
    `bun forge.exe did not preserve spaced args and exit 3 (got ${failure.status})`,
  );
  const bunRunResult = run(
    process.execPath,
    ["run", "forge", "--version"],
    folder,
    env,
  );
  assert(
    !bunRunResult.error &&
      bunRunResult.status === 0 &&
      bunRunResult.stdout.trim() === version,
    `bun run forge --version failed with status ${bunRunResult.status}`,
  );
  const aside = join(dirname(native), `.forge-native-proof-${process.pid}`);
  renameSync(native, aside);
  try {
    copyFileSync(node, native);
    const nodeVersion = run(node, ["--version"], folder).stdout.trim();
    const swapped = run(bunExe, ["--version"], folder, env);
    assert(
      !swapped.error &&
        swapped.status === 0 &&
        swapped.stdout.trim() === nodeVersion &&
        swapped.stdout.trim() !== version,
      "bun forge.exe did not run the native branch directly",
    );
  } finally {
    rmSync(native, { force: true });
    renameSync(aside, native);
  }
  say("trusted bun local entry reaches the native binary");
  rmSync(folder, { recursive: true, force: true });
}

async function main(): Promise<void> {
  const initialRegistry = await startRegistry(true);
  try {
    const env = npmEnv(initialRegistry.port);
    const workflowTarball = await packWorkflow(env);
    await installSet(initialRegistry, workflowTarball);
    await bunLocalProof(initialRegistry, workflowTarball);
    rmSync(join(work, "main-global"), { recursive: true, force: true });
    rmSync(join(work, "main-local"), { recursive: true, force: true });
    await negativeSet(true, workflowTarball, true);
    await negativeSet(false, workflowTarball, false);
  } finally {
    await initialRegistry.close();
    rmSync(work, { recursive: true, force: true });
  }
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message.startsWith("install native proof: ")) return message;
  const code =
    error && typeof error === "object" && "code" in error
      ? error.code
      : undefined;
  return `install native proof failed${typeof code === "string" ? `: ${code}` : ""}`;
}

try {
  await main();
  say("complete");
} catch (error) {
  console.error(errorText(error));
  process.exitCode = 1;
}
