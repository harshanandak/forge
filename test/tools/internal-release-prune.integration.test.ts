import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { fixture, nodePath } from "./internal-release.fixture.ts";

setDefaultTimeout(180_000);
const zero = ["prune", "--keep", "0"];
const versions = (root: string) => join(root, "versions");
const build = (root: string, n: number) => {
  const version = `${n}.0.0`;
  const sha256 = "a".repeat(64);
  const name = version + "-" + sha256.slice(0, 16);
  const folder = join(versions(root), name);
  mkdirSync(folder, { recursive: true });
  const file = join(folder, "install.json");
  writeFileSync(file, JSON.stringify({ version, sha256, files: {} }));
  utimesSync(file, n, n);
  return name;
};

test("prune keeps active, rollback and the newest other by install time", async () => {
  using f = fixture();
  const newest = build(f.root, 9);
  const oldest = build(f.root, 1);
  for (const v of ["2.0.0", "3.0.0"])
    expect((await f.install(await f.pack(v))).code).toBe(0);
  const { active, previous } = await f.status();
  if (!active || !previous) throw Error("Missing rollback pair");
  const saved = join(f.root, "backups");
  mkdirSync(saved);
  writeFileSync(join(saved, "store"), "original");
  const result = await f.installer(["prune"]);
  expect(result.code).toBe(0);
  expect(result.out).toMatch(
    new RegExp(`Removed ${oldest}; freed [1-9]\\d* bytes`),
  );
  expect(readdirSync(versions(f.root)).sort()).toEqual(
    [active, previous, newest].sort(),
  );
  expect((await f.installer(zero)).out).toContain(newest);
  expect(readdirSync(versions(f.root)).sort()).toEqual(
    [active, previous].sort(),
  );
  expect((await f.installer(["rollback"])).code).toBe(0);
  expect((await f.status()).active).toBe(previous);
  expect(readFileSync(join(saved, "store"), "utf8")).toBe("original");
});

test("prune preserves the hand-written rollback launcher", async () => {
  using f = fixture();
  f.handWritten();
  expect((await f.install(await f.pack("1.0.0"))).code).toBe(0);
  expect((await f.installer(zero)).out).toContain("No versions removed");
  expect((await f.installer(["rollback"])).code).toBe(0);
  expect((await f.forge([])).out).toContain("hand-written");
});

test("prune rejects invalid counts and shares the installer lock", async () => {
  using f = fixture();
  for (const value of ["-1", "1.5", "1e2", "", "9007199254740992"])
    expect((await f.installer(["prune", "--keep=" + value])).code).toBe(1);
  using db = new Database(join(f.root, "lock"));
  db.run("BEGIN EXCLUSIVE");
  expect((await f.installer(zero)).err).toContain(
    "Another forge-next install, rollback or prune is running; try again later",
  );
});

test("prune names foreign folders, bad receipts and links without following them", async () => {
  using f = fixture();
  const name = build(f.work, 1);
  const dir = versions(f.root);
  mkdirSync(join(dir, "foreign"), { recursive: true });
  const bad = build(f.root, 2);
  writeFileSync(join(dir, bad, "install.json"), "{}");
  symlinkSync(join(versions(f.work), name), join(dir, name), "junction");
  const reply = await f.installer(zero);
  for (const item of ["foreign", bad, name])
    expect(reply.out).toContain("Leaving unrecognized entry " + item);
  expect(readdirSync(dir).sort()).toEqual(["foreign", bad, name].sort());
  expect(existsSync(join(versions(f.work), name, "install.json"))).toBe(true);
});

test("prune leaves a busy folder intact when rename fails", async () => {
  using f = fixture();
  const name = build(f.root, 1);
  const fault =
    'import fs from "node:fs"; import {syncBuiltinESMExports} from "node:module"; fs.renameSync=()=>{throw Error("busy")};syncBuiltinESMExports()';
  const result = await f.installer(zero, [
    "--import",
    "data:text/javascript," + encodeURIComponent(fault),
  ]);
  expect(result.out).toContain("Leaving " + name);
  expect(readdirSync(f.root).some((item) => item.startsWith("retired-"))).toBe(
    false,
  );
  expect(existsSync(join(versions(f.root), name, "install.json"))).toBe(true);
});

test("install finishes killed prune even on reinstall and never prunes on its own", async () => {
  using f = fixture();
  const tgz = await f.pack("2.0.0");
  expect((await f.install(tgz)).code).toBe(0);
  const name = build(f.root, 1);
  const stop =
    pathToFileURL(resolve("test/fixtures/stop-installer.mjs")).href +
    "?before=3";
  expect((await f.installer(zero, ["--import", stop])).code).not.toBe(0);
  expect(existsSync(join(versions(f.root), name))).toBe(false);
  const retired = () =>
    readdirSync(f.root).filter((x) => x.startsWith("retired-"));
  expect(retired()).toHaveLength(2);
  const other = build(f.root, 3);
  expect((await f.install(tgz)).code).toBe(0);
  expect(retired()).toEqual([]);
  expect(readdirSync(versions(f.root))).toContain(other);
});

test("prune skips a running Forge until it exits", async () => {
  using f = fixture();
  const name = build(f.root, 1);
  const bin = join(
    versions(f.root),
    name,
    "node_modules/@southbrick/forge/dist/bin",
  );
  mkdirSync(bin, { recursive: true });
  const script = join(bin, "forge.js");
  writeFileSync(script, 'console.log("ready");setInterval(()=>{},1000)');
  const child = spawn(nodePath, [script], { env: f.env });
  try {
    await once(child.stdout, "data");
    expect((await f.installer(zero)).out).toContain(name + " in use");
    expect(existsSync(script)).toBe(true);
  } finally {
    child.kill();
    await once(child, "exit");
  }
  expect((await f.installer(zero)).out).toContain("Removed " + name);
  expect(existsSync(script)).toBe(false);
});

test("prune refuses a linked versions directory", async () => {
  using f = fixture();
  const name = build(f.work, 1);
  symlinkSync(versions(f.work), versions(f.root), "junction");
  expect((await f.installer(zero)).code).toBe(1);
  expect(readdirSync(versions(f.work))).toEqual([name]);
});

test.skipIf(process.platform === "win32")(
  "prune ignores a linked install receipt",
  async () => {
    using f = fixture();
    const name = build(f.work, 1);
    const folder = join(versions(f.root), name);
    mkdirSync(folder, { recursive: true });
    symlinkSync(
      join(versions(f.work), name, "install.json"),
      join(folder, "install.json"),
    );
    expect((await f.installer(zero)).out).toContain(
      "Leaving unrecognized entry " + name,
    );
    expect(existsSync(folder)).toBe(true);
  },
);

test("prune retries incomplete removal and leaves unrelated retired folders alone", async () => {
  using f = fixture();
  const name = build(f.root, 1);
  const foreign = join(f.root, "retired-aaaaaaaaaaaaaaaa-" + name);
  mkdirSync(foreign);
  const fault =
    'import fs from "node:fs"; import {syncBuiltinESMExports} from "node:module"; fs.rmSync=()=>{throw Error("busy")};syncBuiltinESMExports()';
  const result = await f.installer(zero, [
    "--import",
    "data:text/javascript," + encodeURIComponent(fault),
  ]);
  expect(result.out).toContain("Could not finish removing " + name);
  expect(readdirSync(versions(f.root))).toEqual([]);
  expect((await f.installer(zero)).out).toContain("Removed " + name);
  expect(existsSync(foreign)).toBe(true);
});

for (const platform of ["linux", "win32", "darwin"]) {
  for (const scenario of [
    "running",
    "failed",
    "empty",
    "missing self",
    "unreadable",
  ]) {
    test(`prune process list on ${platform}: ${scenario}`, async () => {
      using f = fixture();
      const name = build(f.root, 1);
      const path = join(
        versions(f.root),
        name,
        "node_modules/@southbrick/forge/dist/bin/forge.js",
      );
      const sample =
        platform === "win32" ? path.toUpperCase().replaceAll("/", "\\") : path;
      const fault = `
        import fs from "node:fs";
        import cp from "node:child_process";
        import {syncBuiltinESMExports} from "node:module";
        Object.defineProperty(process,"platform",{value:"${platform}"});
        process.env.SystemRoot ||= "C:/Windows";
        const scenario = "${scenario}";
        const path = ${JSON.stringify(sample)};
        const pid = String(process.pid);
        const ids = scenario === "empty" ? [] : scenario === "missing self" ? ["999999"] : [pid,"999999"];
        const list = fs.readdirSync, read = fs.readFileSync;
        fs.readdirSync = (dir,...args) => {
          if(dir !== "/proc") return list(dir,...args);
          if(scenario === "failed") throw Error();
          return ids;
        };
        fs.readFileSync = (file,...args) => {
          if(file === "/proc/"+pid+"/cmdline") return "node\\0installer";
          if(file !== "/proc/999999/cmdline") return read(file,...args);
          if(scenario === "unreadable") throw Error("denied");
          return "node\\0"+path+"\\0";
        };
        cp.spawnSync = () => ({
          status: scenario === "failed" ? 1 : 0,
          stdout: ids.map(id => id === pid ? "  "+pid+" node installer" :
            scenario === "unreadable" ? "999999 " : '999999 node "' + path + '"').join("\\r\\n")
        });
        syncBuiltinESMExports();
      `;
      const reply = await f.installer(zero, [
        "--import",
        "data:text/javascript," + encodeURIComponent(fault),
      ]);
      expect(reply.code).toBe(scenario === "running" ? 0 : 1);
      if (scenario === "running") expect(reply.out).toContain(name + " in use");
      else expect(reply.err).toContain("no versions removed");
      expect(readdirSync(versions(f.root))).toEqual([name]);
    });
  }
}
