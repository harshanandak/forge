import { windowsPrivateFiles } from "../../src/adapters/process/windows-acl.ts";
import { privateFileGuard } from "../../src/adapters/store-sqlite/private-files.ts";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  lstatSync,
} from "node:fs";
import { tmpdir } from "node:os";

import { join } from "node:path";
import { expect, test } from "bun:test";
import {
  doctor,
  doctorShareFailureMessage,
  outcome,
  shareDoctor,
} from "../../src/assembly/doctor.ts";
import {
  POSIX_SEARCH,
  WINDOWS_SEARCH,
} from "../../src/assembly/doctor-program.ts";
import { exitCode, respond } from "../../src/surface/result.ts";
import type { ProcessPort, SpawnOptions } from "../../src/ports/process.ts";
const reply = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  result: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    serverInfo: { name: "forge", version: "1" },
  },
});
const identity = (version = "0.0.18") =>
  JSON.stringify({ version, commit: "a".repeat(40), dirty: false });
const linux = (command: string) => ({
  stdout:
    command === "uname -s"
      ? "Linux\n"
      : command === POSIX_SEARCH
        ? "/usr/bin/forge\n"
        : identity(),
  code: 0,
});
async function probe(
  options: {
    hosts?: string[];
    remote?: { stdout: string; code: number };
    machine?: (command: string) => { stdout: string; code: number };
    launches?: (readonly string[])[];
    kills?: string;
    stopped?: boolean;
    used?: number | "-";
    projectUsed?: number | "-";
    extra?: string;
    platform?: NodeJS.Platform;
    hang?: string;
    elapsed?: number;
    reply?: string;
    ps?: string;
  } = {},
) {
  const calls: SpawnOptions[] = [];
  let time = 0;
  const port: ProcessPort = {
    capability: "forge.process/v1",
    resolve: (path) => ({ kind: "resolved", path }),
    run({ path }, args, opts) {
      options.launches?.push(args);
      const command = args.includes("--") ? args.at(-1)! : "";
      const remote = command.endsWith(" doctor --json")
        ? options.remote
        : command
          ? (options.machine ?? linux)(command)
          : undefined;
      calls.push(opts);
      time += options.elapsed ?? 0;
      const stdout =
        args[0] === "-e"
          ? [options.projectUsed ?? 94, options.used ?? 94].join("\n")
          : path.endsWith("/df")
            ? "Filesystem 1024-blocks Used Available Capacity Mounted on\nfs 100 90 10 94% /\ndev 100 95 5 " +
              (options.used === "-" ? "-" : (options.used ?? 94) + "%") +
              " /device\n" +
              (options.extra ?? "")
            : path.endsWith("/cat")
              ? "oom_kill " + (options.kills ?? "0")
              : path.endsWith("/ps")
                ? (options.ps ??
                  "123 1 00:42 node /app/bin/forge.js check --secret private")
                : (options.reply ?? reply);
      return Promise.resolve({
        stdout: remote?.stdout ?? stdout,
        stderr: "",
        exitCode: remote?.code ?? 0,
        timedOut: path.endsWith(options.hang ?? "never"),
        durationMs: 1,
        signal: null,
        truncated: false,
        supervision: {
          mode: "supervised" as const,
          backend: "process-group" as const,
          supervisorPid: 1,
          stoppedPids: [],
          confirmed: options.stopped ?? true,
          supervisorResidentBytes: 0,
        },
      });
    },
  };
  const value = await doctor(
    port,
    "/project",
    "/device",
    options.platform ?? "linux",
    () => time,
    undefined,
    options.hosts,
  );
  return {
    value,
    calls,
    code: exitCode(value),
    text: respond(value, true).stdout,
  };
}
test("healthy readings pass and other MCP servers are explicitly unchecked", async () => {
  const { code, text, value } = await probe();
  expect(code).toBe(0);
  expect(text).toContain("Other MCP servers were not checked.");
  expect(value.result).toHaveProperty(
    "otherMcpServers",
    "Other MCP servers were not checked.",
  );
}, 5000);
test("failure beats a timeout and includes the device at 95 percent", async () => {
  expect((await probe({ used: 95, hang: "ps" })).code).toBe(1);
}, 5000);
test("kills since boot are informational without attributing a program", async () => {
  const r = await probe({ kills: "1" });
  expect(r.code).toBe(0);
  expect(r.value.result).toMatchObject({
    checks: {
      memory: {
        status: "pass",
        detail:
          "Out-of-memory kills happened since boot. Cannot tell which program was hit.",
      },
    },
  });
}, 5000);
test("unreadable readings and hung mounts stay incomplete", async () => {
  for (const opts of [
    { kills: "?" },
    { hang: "df" },
    { reply: "{}" },
    { ps: "?" },
  ])
    expect((await probe(opts)).code).toBe(2);
}, 5000);
test("unsupported readings are neutral", async () => {
  const r = await probe({ platform: "darwin" });
  expect(r.code).toBe(0);
  expect(r.text).toContain("not available on this system");
}, 5000);
test("each supervised call is limited to four seconds", async () => {
  expect((await probe()).calls.map((c) => c.timeoutMs)).toEqual([
    4000, 4000, 4000, 4000, 4000,
  ]);
}, 5000);
test("twenty seconds stops further launches", async () => {
  const r = await probe({ elapsed: 19000 });
  expect(r.calls.map((c) => c.timeoutMs)).toEqual([4000, 1000]);
  expect(r.code).toBe(2);
}, 5000);
test("process diagnostics are sensitive", async () => {
  expect((await probe()).calls.at(-1)?.sensitive).toBe(true);
}, 5000);
test("orphan information hides arguments", async () => {
  const r = await probe();
  expect(r.text).toContain("123");
  expect(r.text).not.toContain("private");
}, 5000);
test("server uses closed input and fresh isolated state", async () => {
  const first = (await probe()).calls[0]!;
  expect(first.stdin).toEndWith("\n");
  expect(first.env.FORGE_DEVICE_ROOT).toStartWith(join("/project", ".doctor-"));
  expect(first.env.HOME).toBe(first.env.FORGE_DEVICE_ROOT);
}, 5000);
test(
  "no available checks is incomplete",
  () =>
    expect(
      exitCode(outcome({ mcp: { status: "not available on this system" } })),
    ).toBe(2),
  5000,
);
test("Windows only invokes Forge MCP", async () => {
  const r = await probe({ platform: "win32" });
  expect(r.calls).toHaveLength(1);
  expect(r.code).toBe(0);
}, 5000);
test("unconfirmed server shutdown cannot pass", async () => {
  const r = await probe({ stopped: false });
  expect(r.value.result).toMatchObject({
    checks: { mcp: { status: "not finished" } },
  });
}, 5000);

test("unknown usage on another mount does not obscure measured disks", async () => {
  const r = await probe({ extra: "none 0 0 0 - /elsewhere" });
  expect(r.code).toBe(0);
  expect(r.value.result).toMatchObject({
    checks: { filesystems: { status: "pass" }, disk: { status: "pass" } },
  });
}, 5000);
test("unknown usage on the project mount leaves only disk unfinished", async () => {
  const r = await probe({ projectUsed: "-", extra: "none 0 0 0 - /project" });
  expect(r.code).toBe(2);
  expect(r.value.result).toMatchObject({
    checks: {
      filesystems: { status: "pass" },
      disk: { status: "not finished" },
    },
  });
}, 5000);
test("malformed mount rows leave only filesystems unfinished", async () => {
  const r = await probe({ extra: "invalid 50% /elsewhere" });
  expect(r.code).toBe(2);
  expect(r.value.result).toMatchObject({
    checks: {
      filesystems: { status: "not finished" },
      disk: { status: "pass" },
    },
  });
}, 5000);
test("unknown usage on the device mount leaves only disk unfinished", async () => {
  const r = await probe({ used: "-" });
  expect(r.code).toBe(2);
  expect(r.value.result).toMatchObject({
    checks: {
      filesystems: { status: "pass" },
      disk: { status: "not finished" },
    },
  });
}, 5000);
function sandbox(run: (root: string, file: string) => void) {
  const root = mkdtempSync(
    join(process.platform === "linux" ? "/var/tmp" : tmpdir(), "report-"),
  );
  try {
    if (process.platform === "win32")
      privateFileGuard(windowsPrivateFiles(), { requireOwner: true }).directory(
        root,
        true,
      );
    run(root, join(root, "report.json"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
for (const [status, code] of [
  ["pass", 0],
  ["failed", 1],
  ["not finished", 2],
] as const)
  test(
    "private report preserves exit " + code,
    () =>
      sandbox((root, file) => {
        const planted = [
          "labhost",
          "labuser",
          "/home/privateplace",
          "192.0.2.44",
          "workunit.example",
          "workunit",
          "aliceuser",
          "ghp_" + "x".repeat(36),
        ];
        const checks = Object.fromEntries(
          planted.map((detail, i) => ["check" + i, { status, detail }]),
        );
        checks["aliceuser@workunit.example/disk"] = {
          status,
          detail: "workunit",
        };
        const saved = shareDoctor(
          outcome(checks),
          root,
          "report.json",
          {
            HOSTNAME: planted[0],
            USER: planted[1],
            HOME: planted[2],
          },
          ["aliceuser@workunit.example"],
        );
        expect(exitCode(saved)).toBe(code);
        expect(JSON.stringify(saved.result)).toContain("Nothing was uploaded");
        const text = readFileSync(file, "utf8");
        expect(JSON.parse(text)).toMatchObject({
          result: { checks: { check0: { status } } },
        });
        for (const value of planted) expect(text.includes(value)).toBe(false);
        if (process.platform !== "win32")
          expect(statSync(file).mode & 0o777).toBe(0o600);
        expect(readdirSync(root)).toEqual(["report.json"]);
      }),
    10000,
  );
test("only Windows explains how to prepare a new private report folder", () => {
  const message = doctorShareFailureMessage("win32");
  for (const detail of [
    "check it before sharing",
    "unused filename on a local drive",
    "Avoid '..' in the path",
    "new folder outside Git",
    "Only on the new folder",
    "Properties > Security > Advanced",
    "disable inheritance",
    "one permission entry for your account",
    "Full control for this folder, subfolders and files",
    "SYSTEM or Administrators",
    'forge doctor --share "$HOME\\ForgeReports\\health-new.json"',
  ])
    expect(message).toContain(detail);
  expect(doctorShareFailureMessage("linux")).toBe(
    "Could not finish saving a private report. If the file is there, check it before sharing; otherwise choose a new file in a private folder.",
  );
}, 5000);

test(
  "refused redaction creates nothing",
  () =>
    sandbox((root, file) => {
      expect(() =>
        shareDoctor(
          outcome({ mcp: { status: "pass", detail: "x".repeat(8193) } }),
          root,
          file,
          {},
        ),
      ).toThrow(/redact/i);
      expect(readdirSync(root)).toEqual([]);
    }),
  10000,
);
test(
  "existing report stays unchanged",
  () =>
    sandbox((root, file) => {
      writeFileSync(file, "original");
      expect(() =>
        shareDoctor(outcome({ mcp: { status: "pass" } }), root, file, {}),
      ).toThrow(/private/i);
      expect(readFileSync(file, "utf8")).toBe("original");
    }),
  10000,
);
test(
  "report refuses symbolic links",
  () =>
    sandbox((root, file) => {
      const target = join(root, "target");
      const windows = process.platform === "win32";
      if (windows) mkdirSync(target);
      const original = windows ? join(target, "original") : target;
      writeFileSync(original, "original");
      symlinkSync(target, file, windows ? "junction" : "file");
      expect(() =>
        shareDoctor(outcome({ mcp: { status: "pass" } }), root, file, {}),
      ).toThrow(/private/i);
      expect(lstatSync(file).isSymbolicLink()).toBe(true);
      expect(readFileSync(original, "utf8")).toBe("original");
    }),
  10000,
);

test("doctor refuses unsafe or excessive destinations before local work", async () => {
  for (const hosts of [
    ["-oProxyCommand=x"],
    ["a b"],
    ["a;b"],
    ["same", "same"],
    Array.from({ length: 17 }, (_, i) => "lab" + i),
  ]) {
    const launches: (readonly string[])[] = [];
    await expect(probe({ hosts, launches })).rejects.toThrow();
    expect(launches).toHaveLength(0);
  }
}, 5000);
test("doctor reads only named hosts after local checks and discards remote prose", async () => {
  const local = await probe();
  expect(local.value.result).not.toHaveProperty("hosts");
  expect((await probe({ hosts: [] })).text).toBe(local.text);
  for (const options of [{}, { used: 95 }, { hang: "ps" }]) {
    const remote = await probe({
      ...options,
      ps: "123 1 00:42 forge planted-remote-text",
    });
    const launches: (readonly string[])[] = [];
    const r = await probe({
      hosts: ["aliceuser@workunit.example"],
      remote: {
        stdout: JSON.stringify(remote.value).replace(
          "Parent 1",
          "planted-remote-text",
        ),
        code: remote.code,
      },
      launches,
    });
    expect(launches).toHaveLength(9);
    expect(launches[8]).toEqual([
      "-F",
      "none",
      ...[
        "StrictHostKeyChecking=yes",
        "ForwardAgent=no",
        "ControlMaster=no",
        "ControlPath=none",
        "PermitLocalCommand=no",
        "RequestTTY=no",
        "Tunnel=no",
        "IdentitiesOnly=yes",
        "UpdateHostKeys=no",
        "BatchMode=yes",
        "ForwardX11=no",
        "ClearAllForwardings=yes",
        "ConnectTimeout=5",
      ].flatMap((flag) => ["-o", flag]),
      "--",
      "aliceuser@workunit.example",
      `sh -c 'PATH="${"${0%/*}"}:$PATH" exec "$0" "$@"' '/usr/bin/forge' doctor --json`,
    ]);
    expect(r.calls[8]?.timeoutMs).toBe(8000);
    expect(r.code).toBe(remote.code);
    expect(r.value.result).toMatchObject({
      checks: { "aliceuser@workunit.example/mcp": { status: "pass" } },
    });
    expect(r.text).not.toContain("planted-remote-text");
  }
}, 5000);
test("doctor never passes missing, oversized or malformed remote reports", async () => {
  const text = JSON.stringify((await probe()).value);
  for (const stdout of [
    "planted-remote-text",
    "{}",
    text.replace('"mcp"', '"unknown"'),
    text.replace('"pass"', '"planted-remote-text"'),
    text + " ".repeat(70000),
  ]) {
    const r = await probe({ hosts: ["lab"], remote: { stdout, code: 0 } });
    expect(r.code).toBe(2);
    expect(r.text).not.toContain("planted-remote-text");
  }
  const r = await probe({
    hosts: ["one", "two", "three"],
    elapsed: 1600,
    remote: { stdout: text, code: 0 },
  });
  expect(r.calls.map((c) => c.timeoutMs).slice(5)).toEqual([
    8000, 8000, 8000, 7200, 5600, 4000, 2400, 800,
  ]);
  expect(r.text).toContain("three");
  expect(r.code).toBe(2);
}, 5000);
test("doctor names the remote program, its package and version, and reports an old one without using it", async () => {
  const text = JSON.stringify((await probe()).value);
  const used = await probe({
    hosts: ["lab"],
    remote: { stdout: text, code: 0 },
  });
  expect(used.code).toBe(0);
  expect(used.value.result).toMatchObject({
    checks: {
      "lab/program": {
        status: "pass",
        detail: "forge is @southbrick/forge 0.0.18.",
      },
    },
  });
  const launches: (readonly string[])[] = [];
  const old = await probe({
    hosts: ["lab"],
    remote: { stdout: text, code: 0 },
    machine: (command) =>
      command.endsWith("--version --json")
        ? { stdout: "3.1.0", code: 0 }
        : linux(command),
    launches,
  });
  expect(old.code).toBe(2);
  expect(old.text).toContain(
    "No program there could be used: forge is not @southbrick/forge",
  );
  expect(launches.some((args) => args.at(-1)!.endsWith(" doctor --json"))).toBe(
    false,
  );
}, 5000);
for (const [what, folder, file, windows] of [
  ["a user name", "/home/annlee/.local/bin/", "forge-next", false],
  [
    "spaces and punctuation",
    "/srv/Ann Lee (old), v1.2; #3 & co/",
    "forge",
    false,
  ],
  [
    "a Windows user name with a space",
    "C:\\Users\\Ann Lee\\npm\\",
    "forge-next.cmd",
    true,
  ],
] as const)
  for (const usable of [true, false])
    test(`doctor shows only the file name of ${usable ? "a used" : "an unusable"} remote program whose path has ${what}`, async () => {
      const { value } = await probe();
      const launches: (readonly string[])[] = [];
      const r = await probe({
        hosts: ["lab"],
        remote: { stdout: JSON.stringify(value), code: 0 },
        machine: (command) =>
          command === "uname -s"
            ? { stdout: windows ? "" : "Linux", code: windows ? 1 : 0 }
            : command === POSIX_SEARCH || command === WINDOWS_SEARCH
              ? { stdout: `${folder}${file}\n`, code: 0 }
              : { stdout: usable ? identity() : "3.1.0", code: 0 },
        launches,
      });
      expect(r.value.result).toMatchObject({
        checks: usable
          ? {
              "lab/program": {
                detail: `${file} is @southbrick/forge 0.0.18.`,
              },
            }
          : {
              "lab/doctor": {
                detail: `No program there could be used: ${file} is not @southbrick/forge or is too old to say so. Install @southbrick/forge on that machine.`,
              },
            },
      });
      const shown = JSON.stringify(r.value) + r.text;
      for (const part of [folder, "annlee", "Ann Lee", "/srv", "Users"])
        expect(shown).not.toContain(part);
      const asked = launches.map((args) => args.at(-1)!);
      expect(
        asked.filter((command) =>
          command.includes(windows ? file : `'${folder}${file}'`),
        ),
      ).toHaveLength((usable ? 2 : 1) + (windows ? 1 : 0));
    }, 5000);
test(
  "a shared report hides the user name in a remote program path",
  () =>
    sandbox((root, file) => {
      shareDoctor(
        outcome({
          "lab/program": {
            status: "pass",
            detail: "/home/remoteperson/bin/forge",
          },
          "lab2/program": {
            status: "pass",
            detail: "C:\\Users\\otherperson\\npm\\forge-next",
          },
        }),
        root,
        file,
        {},
      );
      const text = readFileSync(file, "utf8");
      expect(text).not.toContain("remoteperson");
      expect(text).not.toContain("otherperson");
    }),
  10000,
);
