import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { addPackedManifest } from "../../tools/release/packed-manifest.ts";
import { findPackage } from "../../tools/internal-release/package.ts";
import { powerShellArgs } from "../powershell.ts";
import {
  digest,
  execute,
  fixture,
  packFolder,
  windows,
  type Reply,
} from "./internal-release.fixture.ts";

setDefaultTimeout(180_000);

const preload = (file: string) => [
  "--import",
  pathToFileURL(resolve("test/fixtures")).href + "/" + file,
];
const stopBefore = (step: number) =>
  preload(`stop-installer.mjs?before=${step}`);
const argsOf = (reply: Reply) =>
  (JSON.parse(reply.out) as { args: string[] }).args;
const versions = (root: string) =>
  existsSync(join(root, "versions")) ? readdirSync(join(root, "versions")) : [];

test("a wrong, missing or outdated digest is refused before npm sees the file", async () => {
  using f = fixture();
  const tgz = await f.pack("1.0.0");
  const right = digest(tgz);
  const wrong = await f.installer(["install", tgz, "--sha256", "0".repeat(64)]);
  expect(wrong).toMatchObject({ code: 1 });
  expect(wrong.err).toContain(right);
  const missing = await f.installer(["install", tgz]);
  expect(missing).toMatchObject({ code: 1 });
  expect(missing.err).toContain("--sha256");
  appendFileSync(tgz, "x");
  expect(await f.installer(["install", tgz, "--sha256", right])).toMatchObject({
    code: 1,
  });
  expect(versions(f.root)).toEqual([]);
  expect(readdirSync(f.bin)).toEqual([]);
});

test("Node 22, with or without SQLite, is refused by name and changes nothing", async () => {
  using f = fixture();
  const tgz = await f.pack("1.0.0");
  const old =
    'data:text/javascript,Object.defineProperty(process,"versions",{value:{node:"22.12.0"}})';
  for (const flags of [[], ["--no-experimental-sqlite"]]) {
    const refused = await f.install(tgz, [...flags, "--import", old]);
    expect(refused).toMatchObject({ code: 1, out: "" });
    expect(refused.err).toBe(
      "forge-next installer: Use Node 24.15 or later in 24.x, or Node 26 and later\n",
    );
  }
  expect([...readdirSync(f.root), ...readdirSync(f.bin)]).toEqual([]);
});

test("the launcher keeps arguments, folder, exit code and environment on every shell", async () => {
  using f = fixture();
  const installed = await f.install(await f.pack("1.0.0"));
  expect(installed).toMatchObject({ code: 0, err: "" });
  const args = ["two words", "100%", "%", "wow!", "a & b", "x|y>z^", "", "é"];
  const seen = { version: "1.0.0", args, cwd: f.caller };
  expect(JSON.parse((await f.forge(args)).out)).toEqual(seen);
  expect((await f.forge(["exit", "37"])).code).toBe(37);
  const shell = (line: string, more: string[] = []) =>
    execute(
      windows
        ? join(
            process.env.ProgramFiles ?? "C:/Program Files",
            "Git/bin/bash.exe",
          )
        : "/bin/sh",
      ["-c", line, "sh", ...more],
      { cwd: f.caller, env: f.env },
    );
  const quoted = [...args, 'say "hi" & go'];
  expect(JSON.parse((await shell('forge-next "$@"', quoted)).out)).toEqual({
    ...seen,
    args: quoted,
  });
  expect((await shell("forge-next exit 37")).code).toBe(37);
  if (!windows) {
    const bare = await execute(
      "/bin/sh",
      ["-c", `'${join(f.bin, "forge-next").replaceAll("'", "'\\''")}' a`],
      { cwd: f.caller, env: { PATH: "/nowhere" } },
    );
    expect(JSON.parse(bare.out)).toEqual({ ...seen, args: ["a"] });
    const waiting = spawn(join(f.bin, "forge-next"), ["wait"], { env: f.env });
    await once(waiting.stdout, "data");
    waiting.kill("SIGTERM");
    expect((await once(waiting, "exit"))[0]).toBe(42);
    return;
  }
  const cmdQuotes = await execute(
    f.env.ComSpec!,
    ["/d", "/s", "/c", String.raw`"forge-next "say \"hi\"" --a="b c""`],
    { cwd: f.caller, env: f.env, windowsVerbatimArguments: true },
  );
  expect(argsOf(cmdQuotes)).toEqual(['say "hi"', "--a=b c"]);
  const powershell = join(
    f.env.SystemRoot!,
    "System32/WindowsPowerShell/v1.0/powershell.exe",
  );
  const viaPowershell = await execute(
    powershell,
    powerShellArgs("forge-next 'two words' '100%' 'wow!' 'a & b'"),
    { cwd: f.caller, env: f.env },
  );
  expect(argsOf(viaPowershell)).toEqual(["two words", "100%", "wow!", "a & b"]);
  const code = await execute(
    powershell,
    powerShellArgs("forge-next exit 37; exit $LASTEXITCODE"),
    { cwd: f.caller, env: f.env },
  );
  expect(code.code).toBe(37);
});

test("FORGE_CWD moves only the command, and a missing folder stops it with exit code 2", async () => {
  using f = fixture();
  f.handWritten();
  const clean =
    'if (process.env._N || process.env._V) throw new Error("leak");';
  expect((await f.install(await f.pack("1.0.0", clean))).code).toBe(0);
  const other = join(f.work, "it's 100% another & project!");
  mkdirSync(join(other, "inner"), { recursive: true });
  mkdirSync(join(f.caller, "inner"));
  const cwd = async (change: NodeJS.ProcessEnv) =>
    (JSON.parse((await f.forge(["x"], change)).out) as { cwd: string }).cwd;
  expect(await cwd({})).toBe(f.caller);
  expect(await cwd({ FORGE_CWD: "" })).toBe(f.caller);
  expect(await cwd({ FORGE_CWD: other })).toBe(other);
  expect(await cwd({ FORGE_CWD: "inner", CDPATH: other })).toBe(
    join(f.caller, "inner"),
  );
  expect((await f.forge(["exit", "37"], { FORGE_CWD: other })).code).toBe(37);
  const missing = join(other, "not here");
  for (const FORGE_CWD of [missing, join(f.bin, "forge-next"), "-"]) {
    const refused = await f.forge(["x"], { FORGE_CWD, OLDPWD: other });
    expect(refused).toMatchObject({ code: 2, out: "" });
    expect(refused.err).toContain(FORGE_CWD);
  }
  if (windows) {
    const line = "forge-next.cmd x & cd & set _";
    const after = await execute(
      f.env.ComSpec!,
      ["/d", "/s", "/c", `"${line}"`],
      {
        cwd: f.caller,
        env: { ...f.env, FORGE_CWD: other },
        windowsVerbatimArguments: true,
      },
    );
    expect(after.out.trim().split(/\r?\n/).slice(1)).toEqual([f.caller]);
  }
  expect((await f.installer(["rollback"])).code).toBe(0);
  expect(await f.forge(["x"], { FORGE_CWD: missing })).toMatchObject({
    code: 0,
  });
});

test("a hand-written launcher becomes a named backup and the old forge stays as it was", async () => {
  using f = fixture();
  f.handWritten();
  const name = windows ? "forge-next.cmd" : "forge-next";
  const backup = join(f.bin, name.replace("next", "next.before-installer"));
  const before = readFileSync(join(f.bin, name));
  const old = join(f.bin, windows ? "forge.cmd" : "forge");
  writeFileSync(old, "the old forge");
  expect((await f.install(await f.pack("1.0.0"), [], [])).code).toBe(0);
  expect(readFileSync(backup)).toEqual(before);
  expect(readFileSync(old, "utf8")).toBe("the old forge");
  const { code, active, previous, launchers } = await f.status();
  expect({ code, previous }).toEqual({
    code: 0,
    previous: "hand-written-launcher",
  });
  expect(launchers[0]).toMatchObject({ path: join(f.bin, name) });
  expect(launchers[0]!.runs).toContain(active!);

  expect((await f.install(await f.pack("1.1.0"))).code).toBe(0);
  expect(readFileSync(backup)).toEqual(before);
  expect(await f.status()).toMatchObject({
    version: "1.1.0",
    previous: active!,
  });

  f.handWritten("another");
  const refused = await f.install(await f.pack("1.2.0"));
  expect(refused.err).toContain("would be overwritten");
  expect(readFileSync(backup)).toEqual(before);
});

test.skipIf(windows)("a linked launcher is kept as a link", async () => {
  using f = fixture();
  writeFileSync(join(f.bin, "real"), "#!/bin/sh\necho linked\n", {
    mode: 0o755,
  });
  symlinkSync("real", join(f.bin, "forge-next"));
  expect((await f.install(await f.pack("1.0.0"))).code).toBe(0);
  expect(readFileSync(join(f.bin, "real"), "utf8")).toContain("linked");
  expect(
    (await execute(join(f.bin, "forge-next.before-installer"), [], {})).out,
  ).toBe("linked\n");
});

for (const first of [true, false])
  test(`${first ? "a first install" : "an update"} stopped before any step leaves the old version active`, async () => {
    using f = fixture();
    f.handWritten();
    if (!first) expect((await f.install(await f.pack("1.0.0"))).code).toBe(0);
    f.store(["INSERT INTO state_migrations VALUES ('001')"]);
    const working = (await f.forge(["hello"])).out;
    expect(working).toContain(first ? "hand-written" : "1.0.0");
    const tgz = await f.pack("2.0.0", "", "2.0.0", ["001", "002"]);
    const record = () =>
      versions(f.root).some(
        (name) =>
          name.startsWith("2.") &&
          existsSync(join(f.root, "versions", name, "install.json")),
      );
    let stops = 0;
    for (let step = 1, recorded = false; ; step++, stops++) {
      const stopped = await f.install(tgz, stopBefore(step));
      if (stopped.code === 0) break;
      expect(stopped.err).toBe("");
      expect((await f.forge(["hello"])).out).toBe(working);
      if (record() && !recorded) {
        recorded = true;
        step = 0;
      }
    }
    expect(stops).toBeGreaterThan(15);
    expect((await f.forge(["hello"])).out).toContain("2.0.0");
    expect(await f.status()).toMatchObject({ code: 0, changed: [] });
  });

test.skipIf(windows)(
  "npm left running by a killed installer cannot damage the next install",
  async () => {
    using f = fixture();
    const tgz = await f.pack("1.0.0");
    const npm = join(f.bin, "npm");
    const go = join(f.work, "go");
    const late = join(f.work, "late");
    writeFileSync(
      npm,
      `#!/bin/sh
folder=$(pwd)
rm "$0"
kill -9 $PPID
while [ -d "${f.work}" ] && [ ! -e "${go}" ]; do sleep 0.05; done
rm -rf "$folder/node_modules"
: > "${late}"
`,
      { mode: 0o755 },
    );
    expect((await f.install(tgz)).code).toBe(null);
    expect(await f.install(tgz)).toMatchObject({ code: 0, err: "" });
    writeFileSync(go, "");
    while (!existsSync(late)) await Bun.sleep(20);
    expect(await f.status()).toMatchObject({ code: 0, changed: [] });
    expect((await f.forge(["x"])).out).toContain('"1.0.0"');
    expect(readdirSync(f.root)).not.toContainEqual(
      expect.stringContaining("staging-"),
    );
  },
);

test("of two installs at once, one wins and the other says why it stopped", async () => {
  using f = fixture();
  const [one, two] = [await f.pack("1.0.0"), await f.pack("2.0.0")];
  const winner = f.install(one);
  while (!readdirSync(f.root).some((name) => name.startsWith("staging-")))
    await Bun.sleep(5);
  const [loser, prune] = await Promise.all([
    f.install(two),
    f.installer(["prune"]),
  ]);
  expect(prune.code).toBe(1);
  expect(prune.err).toContain("Another forge-next");
  expect(loser.code).toBe(1);
  expect(loser.err).toContain("Another forge-next install, rollback or prune");
  expect((await winner).code).toBe(0);
  expect((await f.status()).version).toBe("1.0.0");
});

test("a build that fails its check is not switched to, and is checked away from the real home", async () => {
  using f = fixture();
  expect((await f.install(await f.pack("1.0.0"))).code).toBe(0);
  const crash = await f.install(await f.pack("2.0.0", "process.exit(3);"));
  expect(crash).toMatchObject({ code: 1 });
  const other = await f.install(await f.pack("2.0.1", "", "9.9.9"));
  expect(other.err).toContain("9.9.9");
  const partly = 'if (args[0] === "--help") throw new Error("no parts");';
  expect((await f.install(await f.pack("2.0.2", partly))).err).toContain(
    "no parts",
  );
  expect((await f.status()).version).toBe("1.0.0");
  const homes = `import { writeFileSync } from "node:fs";
for (const name of ["HOME", "USERPROFILE", "FORGE_HOME", "FORGE_DEVICE_ROOT"]) writeFileSync(process.env[name] + "/touched-" + name, "");`;
  expect((await f.install(await f.pack("3.0.0", homes))).code).toBe(0);
  expect(readdirSync(join(f.caller, ".."))).not.toContain("touched-HOME");
});

test("status names changed files, and install never overwrites a finished version", async () => {
  using f = fixture();
  const tgz = await f.pack("1.0.0");
  expect((await f.install(tgz)).code).toBe(0);
  const { active, sha256 } = await f.status();
  expect(sha256).toBe(digest(tgz));
  const file = "node_modules/@southbrick/forge/dist/bin/forge.js";
  const path = join(f.root, "versions", active!, file);
  appendFileSync(path, "\n");
  const changed = readFileSync(path);
  expect(await f.status()).toMatchObject({ code: 1, changed: [file] });
  const again = await f.install(tgz);
  expect(again.err).toContain("changed after its install");
  expect(readFileSync(path)).toEqual(changed);
});

const upgrade = [
  "INSERT INTO state_migrations VALUES ('002')",
  "INSERT INTO state_events VALUES (2), (3)",
];
const start = [
  "INSERT INTO state_migrations VALUES ('001')",
  "INSERT INTO state_events VALUES (1)",
];
const backups = (root: string) =>
  existsSync(join(root, "backups")) ? readdirSync(join(root, "backups")) : [];

test("rollback returns to the previous version, and again to the newer one", async () => {
  using f = fixture();
  expect((await f.installer(["rollback"])).err).toContain("no previous");
  f.store(start);
  await f.install(await f.pack("1.0.0"));
  await f.install(await f.pack("2.0.0"));
  expect(backups(f.root)).toEqual([]);
  expect(await f.installer(["rollback"])).toMatchObject({ code: 0, err: "" });
  expect((await f.forge(["x"])).out).toContain('"1.0.0"');
  expect(await f.installer(["rollback"])).toMatchObject({ code: 0 });
  expect((await f.forge(["x"])).out).toContain('"2.0.0"');
  const { previous } = await f.status();
  appendFileSync(join(f.root, "versions", previous!, "package.json"), "\n");
  expect((await f.installer(["rollback"])).err).toContain("was changed");
  expect((await f.forge(["x"])).out).toContain('"2.0.0"');
});

test("rollback restores the hand-written launcher, unless the store was upgraded meanwhile", async () => {
  using f = fixture();
  f.handWritten();
  f.store(start);
  await f.install(await f.pack("1.0.0", "", "1.0.0", ["001", "002"]));
  expect(await f.installer(["rollback"])).toMatchObject({ code: 0 });
  expect((await f.forge(["x"])).out).toContain("hand-written");
  expect((await f.status()).code).toBe(0);
  expect(await f.installer(["rollback"])).toMatchObject({ code: 0 });
  f.store(upgrade);
  expect(await f.installer(["rollback"])).toMatchObject({ code: 1 });
  expect((await f.forge(["x"])).out).toContain('"1.0.0"');
});

for (const name of ["records.sqlite", "trust.sqlite"])
  test(`an upgrade of ${name} is backed up first, and rollback then needs an explicit option`, async () => {
    using f = fixture();
    const file = f.store(start, name);
    using open = new Database(file);
    open.run("PRAGMA journal_mode=WAL");
    open.run("INSERT INTO state_events VALUES (1)");
    expect((await f.install(await f.pack("1.0.0"))).out).not.toContain(
      "backup",
    );
    const newer = await f.pack("2.0.0", "", "2.0.0", ["001", "002"]);
    const installed = await f.install(newer);
    const [saved, ...others] = backups(f.root);
    expect(others).toEqual([]);
    const backup = join(f.root, "backups", saved!);
    expect(installed.out).toContain(`Verified backup: ${backup}`);
    if (!windows) expect(statSync(backup).mode & 0o777).toBe(0o600);
    {
      using copy = new Database(backup);
      expect(
        copy.query("SELECT count(*) AS n FROM state_events").get(),
      ).toEqual({ n: 2 });
    }
    f.store(upgrade, name);
    const bytes = readFileSync(backup);
    const refused = await f.installer(["rollback"]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("--despite-upgrade");
    expect(refused.out).toContain(backup);
    expect(refused.out).toContain("2 events");
    expect((await f.forge(["x"])).out).toContain('"2.0.0"');
    const forced = await f.installer(["rollback", "--despite-upgrade"]);
    expect(forced.code).toBe(0);
    expect((await f.forge(["x"])).out).toContain('"1.0.0"');
    expect(readFileSync(backup)).toEqual(bytes);
    expect(
      open.query("SELECT max(sequence) AS n FROM state_events").get(),
    ).toEqual({ n: 3 });
  });

test("install does not switch when the store is newer, unreadable or cannot be backed up", async () => {
  using f = fixture();
  await f.install(await f.pack("1.0.0"));
  const file = f.store([...start, ...upgrade]);
  const older = await f.pack("1.1.0");
  expect((await f.install(older)).err).toContain("newer than this package");
  const silent = await f.pack("1.2.0", "", "1.2.0", []);
  expect((await f.install(silent)).err).toContain("migrations.js");
  const newer = await f.pack("2.0.0", "", "2.0.0", ["001", "002", "003"]);
  for (const spoiled of ["ledger", "pages"])
    expect(
      (await f.install(newer, preload(`spoil-installer-backup.mjs?${spoiled}`)))
        .err,
    ).toContain("is not usable");
  rmSync(join(f.root, "backups"), { recursive: true });
  writeFileSync(join(f.root, "backups"), "in the way");
  expect((await f.install(newer)).err).toContain("backups");
  f.store(["PRAGMA user_version=1"]);
  expect((await f.install(newer)).err).toContain("does not know");
  writeFileSync(file, "not a database, but long enough to be read as one");
  expect((await f.install(newer)).err).toContain("not a database");
  expect((await f.status()).version).toBe("1.0.0");
});

test("the package helper accepts only a successful main run that packed the commit", () => {
  const commit = "a".repeat(40);
  const good = {
    databaseId: 7,
    headSha: commit,
    headBranch: "main",
    event: "workflow_dispatch",
    status: "completed",
    conclusion: "success",
  };
  const sum = "b".repeat(64);
  const find = (run: object, pack = "success", log = sum) =>
    findPackage(commit, (args: string[]) =>
      args[1] === "list"
        ? JSON.stringify([run])
        : args.includes("--log")
          ? `x\t${log}  southbrick-forge.tgz\n`
          : JSON.stringify({
              jobs: [
                { name: "Pack artifact", conclusion: pack, databaseId: 8 },
              ],
            }),
    );
  expect(find(good)).toBe(
    `gh run download 7 -R harshanandak/forge -n packed-package -D forge-package\nsha256 ${sum}`,
  );
  for (const bad of [
    { headSha: "c".repeat(40) },
    { headBranch: "topic" },
    { event: "pull_request" },
    { status: "in_progress" },
    { conclusion: "failure" },
  ])
    expect(() => find({ ...good, ...bad })).toThrow("No completed");
  expect(() => find(good, "skipped")).toThrow("No completed");
  expect(() => find(good, "success", "none")).toThrow("one digest");
  expect(() => findPackage("main", () => "[]")).toThrow("full commit");
});

test("the package made from this checkout installs without scripts and saves a note", async () => {
  using f = fixture();
  const source = join(f.work, "source");
  mkdirSync(source);
  const { files } = JSON.parse(readFileSync("package.json", "utf8")) as {
    files: string[];
  };
  for (const name of files)
    cpSync(name, join(source, name), { recursive: true });
  copyFileSync("package.json", join(source, "package.json"));
  addPackedManifest(join(source, "package.json"));
  const tgz = await packFolder(source, f.env);
  const installed = await f.install(tgz);
  expect(installed).toMatchObject({ code: 0, err: "" });
  expect(await f.status()).toMatchObject({ code: 0, changed: [] });
  mkdirSync(join(f.caller, ".forge"));
  writeFileSync(
    join(f.caller, ".forge/config.yaml"),
    "schemaVersion: forge.config/1\nblocks:\n  memory: {}\n",
  );
  const note = await f.forge(
    ["memory", "add", "two words & more!", "--level", "device"],
    { FORGE_DAEMON: "0" },
  );
  expect(note).toMatchObject({ code: 0 });
  expect(note.out).toContain("two words & more!");
  const file = join(f.env.FORGE_DEVICE_ROOT!, "records.sqlite");
  {
    using db = new Database(file);
    db.run("DROP TABLE state_store_generation");
    db.run("DELETE FROM state_migrations WHERE id='013_store_generation'");
  }
  rmSync(join(f.root, "active"));
  const again = await f.install(tgz);
  expect(again.out).toContain(`This build will upgrade ${file}`);
  expect(backups(f.root)).toHaveLength(1);
  const upgraded = await f.forge(
    ["memory", "add", "more", "--level", "device"],
    {
      FORGE_DAEMON: "0",
    },
  );
  expect(upgraded.out).toContain("STORE_UPGRADED");
}, 300_000);
