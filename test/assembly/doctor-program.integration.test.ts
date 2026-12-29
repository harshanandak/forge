import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  findForge,
  forgeVersion,
  POSIX_SEARCH,
  WINDOWS_SEARCH,
} from "../../src/assembly/doctor-program.ts";
import { buildIdentity } from "../../src/version.ts";

setDefaultTimeout(20_000);
const identity = JSON.stringify({ ...buildIdentity, version: "0.0.18" });
const opened: string[] = [];
afterEach(() => {
  for (const dir of opened.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function machine() {
  const dir = mkdtempSync(join(tmpdir(), "forge-program-"));
  opened.push(dir);
  const home = join(dir, "home of one");
  const bin = join(dir, "bin");
  const ran = join(dir, "ran");
  mkdirSync(home);
  mkdirSync(bin);
  const install = (path: string, answer: string, needs = "") => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      `#!/bin/sh\necho "$0 $*" >> '${ran}'\n${needs}\necho '${answer}'\n`,
    );
    chmodSync(path, 0o755);
    return path;
  };
  const run = (command: string) => {
    const result = spawnSync("/bin/sh", ["-c", command], {
      env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
      encoding: "utf8",
    });
    return Promise.resolve({ exitCode: result.status, stdout: result.stdout });
  };
  return { home, bin, ran, install, run };
}

test("this package's own version answer is recognised, and other programs' answers are not", () => {
  expect(forgeVersion(JSON.stringify(buildIdentity))).toBe(
    buildIdentity.version,
  );
  for (const answer of [
    "0.0.18",
    '"0.0.18"',
    '{"version":"3.1.0"}',
    '{"version":"3.1.0","commit":null}',
    '{"version":"3.1.0","dirty":false}',
    '{"version":"1.0.0\\u001b[2J","commit":null,"dirty":false}',
    "Unknown option --json",
    "null",
    "",
  ])
    expect(forgeVersion(answer)).toBeUndefined();
});

test.skipIf(process.platform === "win32")(
  "the new program is used when both are installed side by side, and the old one never starts",
  async () => {
    const m = machine();
    const old = m.install(join(m.bin, "forge"), "3.1.0");
    const next = m.install(join(m.bin, "forge-next"), identity);
    const found = await findForge(m.run);
    expect(found).toMatchObject({
      kind: "found",
      path: next,
      version: "0.0.18",
    });
    if (found.kind !== "found") throw new Error("expected a program");
    await m.run(found.doctor);
    const ran = await Bun.file(m.ran).text();
    expect(ran).toBe(`${next} --version --json\n${next} doctor --json\n`);
    expect(ran).not.toContain(`${old} `);
  },
);

test.skipIf(process.platform === "win32")(
  "an old program alone is named, asked only for its version and never told to run doctor",
  async () => {
    const m = machine();
    const old = m.install(join(m.bin, "forge"), "3.1.0");
    const found = await findForge(m.run);
    expect(found.kind).toBe("missing");
    expect(found).toEqual({
      kind: "missing",
      ...(process.platform === "linux" && { probe: true }),
      detail:
        "No program there could be used: forge is not @southbrick/forge or is too old to say so. Install @southbrick/forge on that machine.",
    });
    expect(await Bun.file(m.ran).text()).toBe(`${old} --version --json\n`);
  },
);

test.skipIf(process.platform === "win32")(
  "a program outside the short SSH path is found, with the helper that npm keeps beside it",
  async () => {
    const m = machine();
    const folder = join(m.home, ".nvm/versions/node/v24.18.0/bin");
    m.install(join(folder, "beside"), "");
    const path = m.install(
      join(folder, "forge"),
      identity,
      "beside >/dev/null || exit 9",
    );
    expect(await findForge(m.run)).toMatchObject({ kind: "found", path });
  },
);

test.skipIf(process.platform === "win32")(
  "a machine with neither program runs nothing",
  async () => {
    const m = machine();
    const found = await findForge(m.run);
    expect(JSON.stringify(found)).toContain("Install @southbrick/forge");
    expect(existsSync(m.ran)).toBe(false);
  },
);

function scripted(answers: Record<string, string>, system = 1) {
  const commands: string[] = [];
  const run = (command: string) => {
    commands.push(command);
    const stdout = answers[command];
    return Promise.resolve({
      exitCode: stdout === undefined ? system : 0,
      stdout: stdout ?? "",
    });
  };
  return { commands, run };
}

test("on Windows the npm launcher runs by name and its path comes from where.exe", async () => {
  const path = "C:\\Users\\Ann Lee\\AppData\\Roaming\\npm\\forge-next.cmd";
  const { commands, run } = scripted({
    [WINDOWS_SEARCH]: `C:\\old\\forge.cmd\r\n${path}\r\n`,
    "forge-next.cmd --version --json": identity,
    "forge.cmd --version --json": "3.1.0",
  });
  expect(await findForge(run)).toEqual({
    kind: "found",
    path,
    version: "0.0.18",
    doctor: "forge-next.cmd doctor --json",
  });
  expect(commands).toEqual([
    "uname -s",
    "where.exe forge-next.cmd forge.cmd",
    "forge-next.cmd --version --json",
  ]);
});

test("an old Windows launcher hides distinct copies farther along PATH without probing them", async () => {
  const { commands, run } = scripted({
    [WINDOWS_SEARCH]: [
      "C:\\Users\\Ann Lee\\Forge.CMD",
      "c:\\users\\ann lee\\forge.cmd",
      "D:\\other\\FORGE.cmd",
      "C:\\bin\\forge.cmd",
    ].join("\r\n"),
    "forge.cmd --version --json": "3.1.0",
  });
  expect(await findForge(run)).toEqual({
    kind: "missing",
    detail:
      "No program there could be used: Forge.CMD is not @southbrick/forge or is too old to say so (it hides another launcher with the same name later on PATH). Install @southbrick/forge on that machine.",
  });
  expect(commands).toEqual([
    "uname -s",
    WINDOWS_SEARCH,
    "forge.cmd --version --json",
  ]);
});

test("a single Windows launcher and repeated spellings of its path have the same diagnosis", async () => {
  const path = "C:\\bin\\forge.cmd";
  for (const listing of [
    path,
    [path, path, path.toUpperCase(), "C:\\bin\\.\\forge.cmd"].join("\r\n"),
  ]) {
    const { run } = scripted({
      [WINDOWS_SEARCH]: listing,
      "forge.cmd --version --json": "3.1.0",
    });
    expect(await findForge(run)).toEqual({
      kind: "missing",
      detail:
        "No program there could be used: forge.cmd is not @southbrick/forge or is too old to say so. Install @southbrick/forge on that machine.",
    });
  }
});

test("a failed Windows probe does not imply an old launcher or affect a different name", async () => {
  const { commands, run } = scripted({
    [WINDOWS_SEARCH]: [
      "C:\\bin\\forge-next.cmd",
      "D:\\other\\forge-next.cmd",
      "C:\\bin\\forge.cmd",
    ].join("\r\n"),
    "forge.cmd --version --json": "3.1.0",
  });
  expect(await findForge(run)).toEqual({
    kind: "missing",
    detail:
      "No program there could be used: forge-next.cmd failed when asked for its version, forge.cmd is not @southbrick/forge or is too old to say so. Install @southbrick/forge on that machine.",
  });
  expect(commands).toEqual([
    "uname -s",
    WINDOWS_SEARCH,
    "forge-next.cmd --version --json",
    "forge.cmd --version --json",
  ]);
});

test("an old Windows forge-next with a hidden copy still allows a current forge", async () => {
  const path = "C:\\bin\\forge.cmd";
  const { commands, run } = scripted({
    [WINDOWS_SEARCH]: [
      path,
      "C:\\old\\forge-next.cmd",
      "D:\\other\\Forge-Next.CMD",
    ].join("\r\n"),
    "forge-next.cmd --version --json": "3.1.0",
    "forge.cmd --version --json": identity,
  });
  expect(await findForge(run)).toEqual({
    kind: "found",
    path,
    version: "0.0.18",
    doctor: "forge.cmd doctor --json",
  });
  expect(commands).toEqual([
    "uname -s",
    WINDOWS_SEARCH,
    "forge-next.cmd --version --json",
    "forge.cmd --version --json",
  ]);
});

test("each unusable program is named with what was wrong, once and without its folder", async () => {
  const folders = [
    "/home/annlee/bin",
    "/srv/Ann Lee (old), v1.2; #3 & co/bin",
    "/opt/quiet",
  ];
  const paths = folders.map((folder) => `${folder}/forge`);
  const next = "/home/annlee/.local/bin/forge-next";
  const asked: string[] = [];
  const found = await findForge((command) => {
    if (command === "uname -s")
      return Promise.resolve({ exitCode: 0, stdout: "Linux" });
    if (command === POSIX_SEARCH)
      return Promise.resolve({
        exitCode: 0,
        stdout: [...paths, next].join("\n"),
      });
    asked.push(command);
    if (command.includes("/opt/quiet/")) return Promise.resolve(undefined);
    return Promise.resolve({
      exitCode: command.includes(next) ? 127 : 0,
      stdout: "3.1.0 /home/annlee",
    });
  });
  expect(found).toEqual({
    kind: "missing",
    probe: true,
    detail:
      "No program there could be used: forge-next failed when asked for its version, forge is not @southbrick/forge or is too old to say so, forge did not answer. Install @southbrick/forge on that machine.",
  });
  for (const path of [...paths, next])
    expect(asked.some((command) => command.includes(`'${path}'`))).toBe(true);
}, 5_000);

test("a machine that cannot be reached is not searched", async () => {
  const { commands, run } = scripted({}, 255);
  expect(JSON.stringify(await findForge(run))).toContain("Could not connect");
  expect(commands).toEqual(["uname -s"]);
});

test("a listed path that could carry another command is never run", async () => {
  const { commands, run } = scripted({
    "uname -s": "Linux",
    [POSIX_SEARCH]:
      "/tmp/x'; touch y; '/forge\n/tmp/\u001b[2J/forge\nforge\n/bin/other\n",
  });
  expect((await findForge(run)).kind).toBe("missing");
  expect(commands).toEqual(["uname -s", POSIX_SEARCH]);
});
