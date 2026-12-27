#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import {
  basename,
  delimiter,
  dirname,
  join,
  relative,
  resolve,
} from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";

const windows = process.platform === "win32";
const entry = "node_modules/@southbrick/forge/dist/bin/forge.js";
const marker = "forge-next launcher made by tools/internal-release";
const oldLauncher = "hand-written-launcher";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const lines = (file) =>
  existsSync(file) ? readFileSync(file, "utf8").split(/\r?\n/) : [];
const fail = (message) => {
  throw new Error(message);
};

function replace(file, text, mode = 0o600) {
  const next = `${file}.${process.pid}.new`;
  writeFileSync(next, text, { mode, flush: true });
  rename(next, file);
}

function rename(from, to) {
  for (let left = 20; ; left--)
    try {
      return renameSync(from, to);
    } catch (error) {
      if (!left || !["EPERM", "EACCES", "EBUSY"].includes(error.code))
        throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
}

function run(command, args, options) {
  const done = spawnSync(command, args, {
    encoding: "utf8",
    windowsHide: true,
    ...options,
  });
  if (done.error || done.status !== 0)
    fail(
      `${command} ${args[0]} failed (${done.error?.code ?? done.signal ?? done.status}): ${done.stderr ?? ""}`,
    );
  return done.stdout;
}

function npmInstall(cwd) {
  const options =
    "install ./forge.tgz --ignore-scripts --global=false --no-audit --no-fund";
  const args = options.split(" ");
  if (!windows) return run("npm", args, { cwd });
  const cli = [dirname(process.execPath), ...searchPath()]
    .map((folder) => join(folder, "node_modules/npm/bin/npm-cli.js"))
    .find(existsSync);
  run(process.execPath, [cli ?? fail("npm was not found"), ...args], { cwd });
}

function searchPath() {
  return (process.env.PATH ?? "").split(delimiter).filter(Boolean);
}

function launchersOnPath() {
  const names = windows ? [".com", ".exe", ".bat", ".cmd", ".ps1", ""] : [""];
  return searchPath()
    .flatMap((folder) => names.map((end) => join(folder, `forge-next${end}`)))
    .filter((file) => existsSync(file) && !lstatSync(file).isDirectory());
}

function packedVersion(bytes) {
  const tar = gunzipSync(bytes);
  for (let at = 0; tar[at];) {
    const name = tar.toString("utf8", at, at + 100).split("\0")[0];
    const size = Number.parseInt(tar.toString("utf8", at + 124, at + 136), 8);
    if (name === "package/package.json") {
      const found = JSON.parse(tar.toString("utf8", at + 512, at + 512 + size));
      if (found.name !== "@southbrick/forge")
        fail(`Not a Forge package: ${found.name}`);
      if (!/^\d+\.\d+\.\d+[0-9A-Za-z.+-]*$/.test(found.version))
        fail("The package has no usable version");
      return found.version;
    }
    at += 512 + Math.ceil(size / 512) * 512;
  }
  fail("The package has no package.json");
}

function fileDigests(folder) {
  const files = {};
  for (const item of readdirSync(folder, {
    recursive: true,
    withFileTypes: true,
  })) {
    const path = join(item.parentPath, item.name);
    const name = relative(folder, path).replaceAll("\\", "/");
    if (item.isDirectory() || name === "install.json") continue;
    files[name] = item.isSymbolicLink()
      ? `link:${readlinkSync(path)}`
      : sha256(readFileSync(path));
  }
  return files;
}

function changedFiles(folder) {
  const now = fileDigests(folder);
  const { files } = json(join(folder, "install.json"));
  return Object.keys({ ...files, ...now }).filter(
    (name) => files[name] !== now[name],
  );
}

function checkBuild(root, folder, version) {
  const home = join(root, "check");
  rmSync(home, { recursive: true, force: true });
  mkdirSync(home);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^FORGE_/i.test(name)),
  );
  for (const name of ["HOME", "USERPROFILE", "FORGE_HOME"]) env[name] = home;
  Object.assign(env, { FORGE_DEVICE_ROOT: home, FORGE_DAEMON: "0" });
  const forge = (...args) =>
    run(process.execPath, [join(folder, entry), ...args], {
      cwd: home,
      env,
      timeout: 60_000,
    });
  const build = JSON.parse(forge("--version", "--json"));
  if (build.version !== version)
    fail(`The build says ${build.version}, the package says ${version}`);
  forge("--help");
  rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  return build;
}

function launcherTexts(root, bin) {
  const sh = (text) =>
    `'${text.replaceAll("\\", "/").replaceAll("'", "'\\''")}'`;
  const cmd = (text) => text.replaceAll("/", "\\").replaceAll("%", "%%");
  const old = join(bin, "forge-next.before-installer");
  const pointer = cmd(join(root, "active"));
  const texts = {
    "forge-next": `#!/bin/sh
# ${marker}
_forge_next_node=${sh(process.execPath)}
[ -x "$_forge_next_node" ] || _forge_next_node=node
_forge_next=
[ ! -f ${sh(join(root, "active"))} ] || read -r _forge_next < ${sh(join(root, "active"))}
case $_forge_next in
'' | ${oldLauncher}) exec ${sh(old)} "$@" ;;
esac
if [ -n "\${FORGE_CWD-}" ]; then
  [ -d "$FORGE_CWD" ] && CDPATH= cd -- "$FORGE_CWD" || {
    printf 'forge-next: FORGE_CWD is not a folder it can use: %s\\n' "$FORGE_CWD" >&2
    exit 2
  }
fi
exec "$_forge_next_node" ${sh(`${root}/versions/`)}"$_forge_next"/${entry} "$@"
`,
  };
  if (windows)
    texts["forge-next.cmd"] = [
      "@echo off",
      `rem ${marker}`,
      "setlocal DisableDelayedExpansion",
      `set "_N=${cmd(process.execPath)}"`,
      'if not exist "%_N%" set "_N=node"',
      'set "_V="',
      `if exist "${pointer}" for /f "usebackq" %%A in ("${pointer}") do if not defined _V set "_V=%%A"`,
      `if "%_V%"=="${oldLauncher}" set "_V="`,
      "if not defined _V goto old",
      'if "%FORGE_CWD%"=="" goto run',
      'cd /d "%FORGE_CWD%" 2>nul && goto run',
      '>&2 echo forge-next: FORGE_CWD is not a folder it can use: "%FORGE_CWD%"',
      "exit /b 2",
      ":run",
      `set "_N=" & set "_V=" & "%_N%" "${cmd(join(root, "versions"))}\\%_V%\\${cmd(entry)}" %*`,
      "exit /b %ERRORLEVEL%",
      ":old",
      `endlocal & "${cmd(old)}.cmd" %*`,
      "",
    ].join("\r\n");
  return texts;
}

function placeLaunchers(root, bin) {
  mkdirSync(bin, { recursive: true });
  let kept = false;
  for (const [name, text] of Object.entries(launcherTexts(root, bin))) {
    const file = join(bin, name);
    const backup = join(bin, name.replace("next", "next.before-installer"));
    const found = lstatSync(file, { throwIfNoEntry: false });
    if (found && !readFileSync(file, "utf8").includes(marker)) {
      if (lstatSync(backup, { throwIfNoEntry: false })) {
        if (!readFileSync(backup).equals(readFileSync(file)))
          fail(`Move ${backup} away first: it would be overwritten`);
      } else if (found.isSymbolicLink())
        symlinkSync(readlinkSync(file), backup);
      else {
        copyFileSync(file, `${backup}.new`);
        renameSync(`${backup}.new`, backup);
      }
      console.log(`Kept the old launcher as ${backup}`);
    }
    kept ||= existsSync(backup);
    replace(file, text, 0o755);
  }
  return kept;
}

let DatabaseSync;
let held;
function lock(root) {
  mkdirSync(join(root, "versions"), { recursive: true, mode: 0o700 });
  held = new DatabaseSync(join(root, "lock"), { timeout: 0 });
  try {
    held.exec("BEGIN EXCLUSIVE");
  } catch {
    fail(
      "Another forge-next install, rollback or prune is running; try again later",
    );
  }
}

function readStore(file, read) {
  const db = new DatabaseSync(file, { readOnly: true, timeout: 5_000 });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

const ledger = (file) =>
  readStore(file, (db) => {
    if (db.prepare("PRAGMA user_version").get().user_version !== 0)
      fail(`${file} has a schema this installer does not know`);
    const rows = db.prepare("SELECT id FROM state_migrations ORDER BY id");
    return rows.all().map(({ id }) => id);
  });

function deviceStores() {
  const { FORGE_DEVICE_ROOT, HOME, USERPROFILE } = process.env;
  const folder = FORGE_DEVICE_ROOT?.trim()
    ? resolve(FORGE_DEVICE_ROOT)
    : join(HOME ?? USERPROFILE ?? homedir(), ".forge");
  return ["records.sqlite", "trust.sqlite"]
    .map((name) => ({ name, folder, file: join(folder, name) }))
    .filter(({ file }) => existsSync(file))
    .map((store) => ({ ...store, ids: ledger(store.file) }));
}

function knownUpgrades(folder) {
  const module = join(
    folder,
    dirname(entry),
    "../src/core/state/migrations.js",
  );
  const show =
    "const m = await import(process.argv[1]); console.log(JSON.stringify(m.stateMigrations.map((step) => step.id)))";
  const args = ["--input-type=module", "-e", show, pathToFileURL(module).href];
  return JSON.parse(run(process.execPath, args));
}

function backUpBeforeUpgrade(root, build, stores) {
  if (!stores.length) return;
  const known = knownUpgrades(join(root, "versions", build));
  for (const { name, file, ids } of stores) {
    const newer = ids.filter((id) => !known.includes(id));
    if (newer.length)
      fail(
        `${file} is newer than this package (${newer}), which could not write to it; install a newer package`,
      );
    if (known.every((id) => ids.includes(id))) continue;
    const backup = join(
      root,
      "backups",
      `${name}.before-${build}-${Date.now()}`,
    );
    mkdirSync(dirname(backup), { recursive: true, mode: 0o700 });
    writeFileSync(`${backup}.new`, "", { mode: 0o600 });
    readStore(file, (db) =>
      db.exec(`VACUUM INTO '${`${backup}.new`.replaceAll("'", "''")}'`),
    );
    const check = readStore(`${backup}.new`, (db) =>
      db.prepare("PRAGMA integrity_check").get(),
    );
    if (
      check.integrity_check !== "ok" ||
      `${ledger(`${backup}.new`)}` !== `${ids}`
    )
      fail(`The backup of ${file} is not usable`);
    renameSync(`${backup}.new`, backup);
    console.log(
      `This build will upgrade ${file}; older builds then refuse to write to it.\nVerified backup: ${backup}`,
    );
  }
}

const pointerText = (active, previous, stores) =>
  `${active}\n${previous}\n${JSON.stringify(Object.fromEntries(stores.map(({ name, ids }) => [name, ids])))}\n`;

function describeUpgrade(root, { name, folder, file }, base) {
  const lastEvent = (path) =>
    readStore(path, (db) =>
      db.prepare("SELECT max(sequence) AS last FROM state_events").get(),
    ).last ?? 0;
  const [backup] = [join(root, "backups"), folder]
    .filter(existsSync)
    .flatMap((place) => readdirSync(place).map((item) => join(place, item)))
    .filter((path) => basename(path).startsWith(`${name}.before-`))
    .filter((path) => !/\.new$|-(?:journal|shm|wal)$/.test(path))
    .filter((path) => ledger(path).every((id) => base.includes(id)))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  console.log(
    `${file} was upgraded since; the previous build will refuse to write to it.`,
  );
  console.log(
    backup
      ? `Backup: ${backup}\nRestoring it would lose everything saved since ${statSync(backup).mtime.toISOString()}: ${lastEvent(file) - lastEvent(backup)} events. This command never restores it.`
      : "No backup that the previous build can use was found.",
  );
}

function rollback(root, despiteUpgrade) {
  lock(root);
  const pointer = join(root, "active");
  const [active, previous, seen] = lines(pointer);
  if (!previous) fail("There is no previous version to go back to");
  const folder = join(root, "versions", previous);
  if (previous !== oldLauncher) {
    if (changedFiles(folder).length)
      fail(`${folder} was changed after its install; nothing was switched`);
    checkBuild(root, folder, json(join(folder, "install.json")).version);
  }
  const stores = deviceStores();
  const known = previous === oldLauncher ? undefined : knownUpgrades(folder);
  let upgraded = false;
  for (const store of stores) {
    const base = known ?? JSON.parse(seen || "{}")[store.name] ?? [];
    if (store.ids.every((id) => base.includes(id))) continue;
    upgraded = true;
    describeUpgrade(root, store, base);
  }
  if (upgraded && !despiteUpgrade)
    fail("Nothing was switched. Pass --despite-upgrade to switch anyway");
  replace(pointer, pointerText(previous, active, stores));
  console.log(
    `forge-next is now ${previous}. Project stores were not checked; an upgraded one has its backup in .forge/state-backups.`,
  );
}

function linuxCommand(pid) {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
}

function runningVersions() {
  const normalize = (s) =>
    windows ? s.toLowerCase().replaceAll("\\", "/") : s;
  const options = { timeout: 15000, maxBuffer: 16777216 };
  try {
    if (process.platform === "linux") {
      const pids = readdirSync("/proc").filter((pid) => /^\d+$/.test(pid));
      const rows = new Map(pids.map((pid) => [pid, linuxCommand(pid)]));
      if (!rows.get(String(process.pid))) throw Error();
      const args = new Set(
        [...rows.values()].flatMap((row) => row.split("\0")),
      );
      return (folder) => args.has(join(folder, entry));
    }
    const shell = "System32/WindowsPowerShell/v1.0/powershell.exe";
    const script =
      '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process -Filter "Name=\'node.exe\'" -ErrorAction Stop | ForEach-Object { Write-Output "$($_.ProcessId) $($_.CommandLine)" }';
    const output = windows
      ? run(
          join(process.env.SystemRoot, shell),
          ["-NoProfile", "-NonInteractive", "-Command", script],
          options,
        )
      : run("/bin/ps", ["-axww", "-o", "pid=,command="], options);
    const rows = normalize(output).trim().split(/\r?\n/);
    if (
      !rows.some((row) => row.trimStart().startsWith(process.pid + " ")) ||
      rows.some((row) => /^\s*\d+\s*(?:\(node\))?$/.test(row))
    )
      throw Error();
    return (folder) =>
      rows.some((row) => row.includes(normalize(join(folder, entry))));
  } catch {
    fail("Cannot verify running Forge processes; no versions removed");
  }
}

function removeRetired(folder, name) {
  try {
    let bytes = 0;
    for (const file of readdirSync(folder, {
      recursive: true,
      withFileTypes: true,
    }))
      if (file.isFile())
        bytes += lstatSync(join(file.parentPath, file.name)).size;
    rmSync(folder, { recursive: true });
    console.log(`Removed ${name}; freed ${bytes} bytes`);
    return 1;
  } catch (error) {
    console.log(`Could not finish removing ${name}: ${error.message}`);
    return 0;
  }
}

function cleanupRetired(root) {
  let removed = 0;
  for (const item of readdirSync(root, { withFileTypes: true })) {
    const match = /^retired-[a-f0-9]{16}-(.+)\.json$/.exec(item.name);
    const record = join(root, item.name);
    if (!match || !item.isFile() || installedAt(record, match[1]) === undefined)
      continue;
    const folder = record.slice(0, -5);
    const stat = lstatSync(folder, { throwIfNoEntry: false });
    if (stat?.isDirectory()) removed += removeRetired(folder, match[1]);
    if (!existsSync(folder)) rmSync(record);
  }
  return removed;
}

function installedAt(record, name) {
  try {
    const stat = lstatSync(record);
    if (!stat.isFile()) return;
    const { version, sha256, files } = json(record);
    if (
      files &&
      /^[a-f0-9]{64}$/.test(sha256) &&
      name === `${version}-${sha256.slice(0, 16)}`
    )
      return stat.mtimeMs;
  } catch {
    return;
  }
}

function prune(root, keep = "1") {
  if (!/^\d+$/.test(keep) || !Number.isSafeInteger(Number(keep)))
    fail("Pass a non-negative integer for --keep");
  lock(root);
  const versions = join(root, "versions");
  if (!lstatSync(versions).isDirectory()) fail("Expected a versions directory");
  const [active, previous] = lines(join(root, "active"));
  const candidates = [];
  for (const item of readdirSync(versions, { withFileTypes: true })) {
    const { name } = item;
    const folder = join(versions, name);
    const time = item.isDirectory()
      ? installedAt(join(folder, "install.json"), name)
      : undefined;
    if (time === undefined) console.log(`Leaving unrecognized entry ${name}`);
    else if (name !== active && name !== previous)
      candidates.push({ folder, name, time });
  }
  candidates.sort((a, b) => b.time - a.time);
  const running = runningVersions();
  let removed = cleanupRetired(root);
  for (const { folder, name } of candidates.slice(Number(keep))) {
    if (running(folder)) {
      console.log(`Leaving ${name} in use`);
      continue;
    }
    const id = randomBytes(8).toString("hex");
    const retired = join(root, `retired-${id}-${name}`);
    const receipt = retired + ".json";
    let linked = false;
    try {
      linkSync(join(folder, "install.json"), receipt);
      linked = true;
      renameSync(folder, retired);
    } catch (error) {
      if (linked) rmSync(receipt);
      console.log(`Leaving ${name}: ${error.message}`);
      continue;
    }
    removed += removeRetired(retired, name);
    if (!existsSync(retired)) rmSync(receipt);
  }
  if (!removed) console.log("No versions removed");
}

function newStaging(root) {
  const start = "staging-";
  for (const name of readdirSync(root).filter((it) => it.startsWith(start)))
    try {
      rmSync(join(root, name), { recursive: true, force: true });
    } catch {
      console.log(`${join(root, name)} is still in use; delete it later`);
    }
  return mkdtempSync(join(root, start));
}

function install(root, bin, tarball, expected = "") {
  const digest = expected.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(digest))
    fail("Pass --sha256 with the 64-digit digest that CI printed");
  const bytes = readFileSync(tarball ?? fail("Name the .tgz file to install"));
  if (sha256(bytes) !== digest)
    fail(`Wrong digest: ${tarball} is ${sha256(bytes)}; nothing was installed`);
  const version = packedVersion(bytes);
  const name = `${version}-${digest.slice(0, 16)}`;
  const folder = join(root, "versions", name);
  const record = join(folder, "install.json");
  lock(root);
  cleanupRetired(root);
  if (existsSync(record)) {
    if (changedFiles(folder).length)
      fail(`${folder} was changed after its install; move it away first`);
    checkBuild(root, folder, version);
  } else {
    const staging = newStaging(root);
    writeFileSync(join(staging, "package.json"), '{"private":true}\n');
    writeFileSync(join(staging, "forge.tgz"), bytes);
    npmInstall(staging);
    const { commit } = checkBuild(root, staging, version);
    const files = fileDigests(staging);
    const installed = { version, commit, sha256: digest, files };
    replace(join(staging, "install.json"), JSON.stringify(installed));
    rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
    rename(staging, folder);
  }
  const pointer = join(root, "active");
  const [active] = lines(pointer);
  const stores = deviceStores();
  if (active !== name) backUpBeforeUpgrade(root, name, stores);
  const previous = placeLaunchers(root, bin) ? oldLauncher : "";
  if (active !== name)
    replace(pointer, pointerText(name, active ?? previous, stores));
  console.log(`forge-next is now ${name}`);
  const [first] = launchersOnPath();
  if (!first || realpathSync(dirname(first)) !== realpathSync(bin))
    console.log(`Put ${bin} on PATH first; the shell now finds ${first}`);
}

function launcherTarget(file, root, active) {
  const text = readFileSync(file, "latin1");
  if (text.includes(marker))
    return active && active !== oldLauncher
      ? join(root, "versions", active, entry)
      : join(dirname(file), "forge-next.before-installer");
  return /[^"'\s]+forge\.js/.exec(text)?.[0] ?? realpathSync(file);
}

function status(root, asJson) {
  const [active, previous] = lines(join(root, "active"));
  const folder = join(root, "versions", active ?? "");
  const known = active && existsSync(join(folder, "install.json"));
  const installed = known ? json(join(folder, "install.json")) : {};
  const report = {
    active: active || null,
    ...installed,
    files: undefined,
    changed: known ? changedFiles(folder) : null,
    previous: previous || null,
    launchers: launchersOnPath().map((path) => ({
      path,
      runs: launcherTarget(path, root, active),
    })),
  };
  console.log(JSON.stringify(report, null, asJson ? 0 : 2));
  if (active !== oldLauncher && (!known || report.changed.length))
    process.exitCode = 1;
}

function main() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (!(major >= 26 || (major === 24 && minor >= 15)))
    fail("Use Node 24.15 or later in 24.x, or Node 26 and later");
  ({ DatabaseSync } = process.getBuiltinModule("node:sqlite"));
  const text = { type: "string" };
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      root: text,
      keep: text,
      bin: text,
      sha256: text,
      json: { type: "boolean" },
      "despite-upgrade": { type: "boolean" },
    },
  });
  const [command, input] = positionals;
  const root = resolve(values.root ?? join(homedir(), ".forge-next"));
  const [found] = launchersOnPath();
  const bin = resolve(
    values.bin ?? (found ? dirname(found) : join(root, "bin")),
  );
  if (windows && /[^ -~]/.test(root + bin + process.execPath))
    fail("cmd cannot run a launcher from a path with accented letters");
  if (command === "install") install(root, bin, input, values.sha256);
  else if (command === "prune") prune(root, values.keep);
  else if (command === "status") status(root, values.json);
  else if (command === "rollback") rollback(root, values["despite-upgrade"]);
  else
    fail(
      "Usage: install <tgz> --sha256 <digest> | prune [--keep <n>] [--root <folder>] | status [--json] | rollback [--despite-upgrade]",
    );
}

try {
  main();
} catch (error) {
  console.error(`forge-next installer: ${error.message}`);
  process.exitCode = 1;
}
