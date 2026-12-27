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
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { addPackedManifest } from "../../tools/release/packed-manifest.ts";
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

const stopBefore = (step: number) => [
  "--import",
  `${pathToFileURL(resolve("test/fixtures/stop-installer.mjs")).href}?before=${step}`,
];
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
    const working = (await f.forge(["hello"])).out;
    expect(working).toContain(first ? "hand-written" : "1.0.0");
    const tgz = await f.pack("2.0.0");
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

test("of two installs at once, one wins and the other says why it stopped", async () => {
  using f = fixture();
  const [one, two] = [await f.pack("1.0.0"), await f.pack("2.0.0")];
  const winner = f.install(one);
  while (!versions(f.root).length) await Bun.sleep(5);
  const loser = await f.install(two);
  expect(loser.code).toBe(1);
  expect(loser.err).toContain("Another forge-next install or rollback");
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
  const installed = await f.install(await packFolder(source, f.env));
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
  expect(existsSync(join(f.env.FORGE_DEVICE_ROOT!, "records.sqlite"))).toBe(
    true,
  );
});
