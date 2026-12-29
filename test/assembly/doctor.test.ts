import { hostProbe } from "../../src/adapters/process/doctor-host.ts";
import { randomUUID } from "node:crypto";
import { realpathSync, chmodSync } from "node:fs";
import { LocalState } from "../../src/assembly/state.ts";
import { loadBinding } from "../../src/adapters/store-sqlite/index.ts";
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
    device?: string;
    problem?: string;
    signal?: AbortSignal;
    now?: () => number;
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
        timedOut:
          command === options.hang || path.endsWith(options.hang ?? "never"),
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
    options.device ?? join(realpathSync(tmpdir()), randomUUID()),
    options.platform ?? "linux",
    options.now ?? (() => time),
    options.signal,
    options.hosts,
    () =>
      options.problem
        ? {
            problem: options.problem,
            error: {
              code: "INPUT_INVALID",
              retry: "never",
              message: "Project hidden-folder: " + options.problem,
              repair: "Run forge config show",
              reconcileWith: "config.show",
            },
          }
        : undefined,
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

test("missing storage lists all skipped checks on Windows", async () => {
  const r = await probe({ platform: "win32" });
  expect(r.value.result).toMatchObject({
    checks: { storage: { detail: "uninitialized, writes untested" } },
  });
  expect(r.value.warnings[0]?.message).toBe(
    "Skipped 5 local checks: storage, filesystems, disk, memory, processes.",
  );
}, 5000);
test("a settings failure keeps repair advice when MCP is unfinished and shares no source", async () => {
  const r = await probe({
    reply: "{}",
    problem:
      ".forge/config.yaml: config is not valid strict YAML: bad at line 2, column 4:\nprivate-value",
  });
  expect(r.value).toMatchObject({
    status: "FAIL",
    error: { repair: "Run forge config show", reconcileWith: "config.show" },
    result: {
      checks: {
        mcp: { status: "not finished" },
        settings: {
          status: "failed",
          detail: ".forge/config.yaml, line 2, column 4",
        },
      },
    },
  });
  sandbox((root, file) => {
    shareDoctor(r.value, root, file, {});
    for (const value of ["hidden-folder", "private-value", root])
      expect(r.text + readFileSync(file, "utf8")).not.toContain(value);
  });
}, 5000);
test("remote recomputation accepts legacy checks and counts each new check without copying detail", async () => {
  const pass = { status: "pass" } as const;
  const old = {
    mcp: pass,
    disk: pass,
    memory: pass,
    processes: pass,
    filesystems: pass,
  };
  for (const key of ["", "storage", "settings"]) {
    const report = outcome(
      key
        ? { ...old, [key]: { status: "failed", detail: "remote-private" } }
        : old,
    );
    const r = await probe({
      hosts: ["lab"],
      remote: { stdout: JSON.stringify(report), code: exitCode(report) },
    });
    expect(r.code).toBe(key ? 1 : 0);
    expect(r.text).not.toContain("remote-private");
    expect(r.value.result).toMatchObject({
      checks: {
        ["lab/" + (key || "mcp")]: { status: key ? "failed" : "pass" },
      },
    });
  }
}, 5000);
test("only verified private empty folders are neutral and permissions stay unchanged", async () => {
  const device = realpathSync(mkdtempSync(join(tmpdir(), "doctor-root-")));
  try {
    const native =
      process.platform === "win32" ? windowsPrivateFiles() : undefined;
    native?.protect(device, `D:P(A;OICI;FA;;;${native.sid})`);
    expect((await probe({ device })).value.result).toMatchObject({
      checks: { storage: { detail: "uninitialized, writes untested" } },
    });
    writeFileSync(join(device, "unknown"), "private");
    expect((await probe({ device })).code).toBe(2);
    rmSync(join(device, "unknown"));
    if (native)
      native.protect(device, `D:P(A;OICI;FA;;;${native.sid})(A;;FR;;;AU)`);
    else chmodSync(device, 0o755);
    const permissions = () => native?.read(device) ?? statSync(device).mode;
    const before = permissions();
    expect((await probe({ device })).code).toBe(1);
    expect(permissions()).toBe(before);
    expect(readdirSync(device)).toEqual([]);
  } finally {
    rmSync(device, { recursive: true, force: true });
  }
}, 15000);
test.skipIf(process.platform !== "win32")(
  "Windows unsafe ancestor advice survives a missing child",
  async () => {
    const parent = realpathSync(mkdtempSync(join(tmpdir(), "doctor-parent-")));
    try {
      const native = windowsPrivateFiles();
      native.protect(parent, `D:P(A;OICI;FA;;;${native.sid})(A;;FW;;;AU)`);
      const r = await probe({ device: join(parent, "missing", "device") });
      expect(r.code).toBe(1);
      expect(r.text).toContain("unsafe Windows ancestor");
      expect(r.text).toContain("icacls");
      expect(r.text).not.toContain(parent);
      expect(readdirSync(parent)).toEqual([]);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  },
  10000,
);
test("healthy records pass, cancellation and a held lock stay incomplete within the remaining budget", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "doctor-store-")));
  const device = join(base, "device");
  try {
    const state = LocalState.deviceRecords(device);
    try {
      await state.open(true);
    } finally {
      await state.close();
    }
    const snapshot = () =>
      readdirSync(device)
        .sort()
        .map((name) => {
          const path = join(device, name);
          const info = statSync(path);
          return [name, info.mode, info.isFile() ? readFileSync(path) : null];
        });
    const before = snapshot();
    expect((await probe({ device })).value.result).toMatchObject({
      checks: { storage: { status: "pass" } },
    });
    expect(snapshot()).toEqual(before);
    expect(
      (await probe({ device, signal: AbortSignal.abort() })).value.result,
    ).toMatchObject({ checks: { storage: { status: "not finished" } } });
    const connect = await loadBinding();
    const lock = connect(join(device, "records.sqlite"), false);
    try {
      lock.exec("BEGIN EXCLUSIVE");
      const locked = snapshot();
      let start = true;
      const begin = performance.now();
      const r = await probe({
        device,
        now: () => {
          if (start) {
            start = false;
            return 0;
          }
          return 19800 + performance.now() - begin;
        },
      });
      expect(performance.now() - begin).toBeLessThan(950);
      expect(r.value.result).toMatchObject({
        checks: { storage: { status: "not finished" } },
      });
      expect(r.code).toBe(2);
      expect(snapshot()).toEqual(locked);
    } finally {
      lock.close();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}, 15000);

const ready = [...Array<string>(14).fill("y"), "v24.15.0", "94", ""];
async function inspectHost(fields: string[], stop?: "abort" | "timeout") {
  const controller = new AbortController();
  const commands: string[] = [];
  const r = await probe({
    hosts: ["lab"],
    signal: controller.signal,
    ...(stop === "timeout" ? { hang: hostProbe } : {}),
    machine(command) {
      commands.push(command);
      if (command === "uname -s") return linux(command);
      if (command === POSIX_SEARCH) return { stdout: "", code: 0 };
      if (stop === "abort") controller.abort();
      return { stdout: fields.join("\n"), code: 0 };
    },
  });
  expect(commands).toEqual(["uname -s", POSIX_SEARCH, hostProbe]);
  expect(r.calls.at(-1)).toMatchObject({
    timeoutMs: 8000,
    maxOutputBytes: 65536,
    sensitive: true,
  });
  return r;
}

for (const [index, code] of [
  "distribution",
  "libc",
  "architecture",
  "root",
  "ownership",
  "launcher",
  "git",
  "certificates",
  "packageManager",
  "ps",
  "df",
  "cat",
  "vmstat",
  "prefix",
].entries()) {
  test(
    "doctor isolates missing host prerequisite " + code,
    async () => {
      const r = await inspectHost(ready.with(index, "n"));
      expect(r.code).toBe(index < 6 ? 1 : 2);
      expect(r.text).toContain(code + ": ");
      expect(r.value.result).toMatchObject({
        checks: {
          "lab/prerequisites": {
            status: index < 6 ? "failed" : "not finished",
          },
        },
      });
    },
    5000,
  );
}

test("musl, root and a foreign launcher outrank missing ps and low disk in order", async () => {
  const r = await inspectHost(
    ready.with(1, "n").with(3, "n").with(5, "n").with(9, "n").with(15, "95"),
  );
  expect(r.code).toBe(1);
  expect(r.text).toMatch(/libc: .*root: .*launcher: .*ps: .*disk: /);
}, 5000);

for (const [version, supported] of [
  ["missing", false],
  ["v24.14.0", false],
  ["v24.15.0", true],
  ["v25.0.0", false],
  ["v26.0.0", true],
  ["26.1.0", true],
] as const) {
  test(
    "host prerequisites without Forge on Node " + version,
    async () => {
      const r = await inspectHost(ready.with(14, version));
      expect(r.code).toBe(2);
      expect(r.value.result).toMatchObject({
        checks: {
          "lab/doctor": { status: "not finished" },
          "lab/prerequisites": { status: supported ? "pass" : "not finished" },
        },
      });
      if (!supported) expect(r.text).toContain("node: Install Node");
    },
    5000,
  );
}

test("doctor never accepts or repeats malformed, oversized or incomplete evidence", async () => {
  for (const fields of [
    ready.with(0, "u"),
    ready.with(0, "/home/private-user"),
    ready.with(14, "v26.0.0 private-user"),
    ready.with(15, "unknown"),
    ready.slice(1),
    ["private-user".repeat(6000)],
    [...ready, ""],
  ]) {
    const r = await inspectHost(fields);
    expect(r.value.result).toMatchObject({
      checks: { "lab/prerequisites": { status: "not finished" } },
    });
    expect(r.text).not.toContain("private-user");
  }
}, 10000);

test("doctor discards a prerequisite reply after abort or timeout", async () => {
  for (const stop of ["abort", "timeout"] as const) {
    const r = await inspectHost(ready, stop);
    expect(r.value.result).toMatchObject({
      checks: { "lab/prerequisites": { status: "not finished" } },
    });
  }
}, 5000);

test("usable Forge and unreachable hosts skip the prerequisite command", async () => {
  for (const reachable of [true, false]) {
    const launches: (readonly string[])[] = [];
    await probe({
      hosts: ["lab"],
      launches,
      machine: reachable ? linux : () => ({ stdout: "", code: 255 }),
    });
    const commands = launches
      .filter((args) => args.includes("--"))
      .map((args) => args.at(-1));
    expect(commands).not.toContain(hostProbe);
    if (!reachable) expect(commands).toEqual(["uname -s"]);
  }
}, 5000);

test("a Mac without Forge is not given Linux install advice", async () => {
  const launches: (readonly string[])[] = [];
  const r = await probe({
    hosts: ["mac"],
    launches,
    machine: (command) => ({
      stdout: command === "uname -s" ? "Darwin\n" : "",
      code: 0,
    }),
  });
  expect(launches.map((args) => args.at(-1))).not.toContain(hostProbe);
  expect(r.value.result).toMatchObject({
    checks: { "mac/doctor": { status: "not finished" } },
  });
  expect(r.text).not.toContain("mac/prerequisites");
}, 5000);
