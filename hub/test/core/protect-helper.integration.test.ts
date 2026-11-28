/// <reference types="bun" />

import { afterAll, afterEach, expect, test } from "bun:test";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { windowsDirectoryCreator } from "../../src/adapters/windows-security.ts";
import {
  createPathProtection,
  UnverifiedDirectoryCreation,
  type ProtectionDeps,
} from "../../src/core/protect.ts";
import { coldStart, type Sample } from "./protect-helper-probe.fixture.ts";
import { fileText, protectionFixture, timeout } from "./protect-fixture.ts";
import {
  fail,
  ok,
  recorder,
  startup,
  type Launch,
  type Result,
} from "./protect-runner.fixture.ts";
import { frozenDirectoryOutcome } from "./protect-windows-reference.ts";

const windows = process.platform === "win32";
const { temp, cleanup } = protectionFixture();
const here = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const entry = here("../../bin/windows-security-helper.mjs");
const stub = here("./protect-helper.fixture.mjs");
const probe = here("./protect-helper-probe.fixture.mjs");
const wrapper = here("./protect-helper-runtime.fixture.mjs");
const rows = [30, 35, 37, ...Array.from({ length: 16 }, (_, i) => i + 75)];
const covered = new Set<number>();
const cover = (list: string) => {
  for (const row of list.split(" ")) covered.add(Number(row));
};
const withHelper = (helper: string, deps: Partial<ProtectionDeps>) =>
  ({ ...deps, helper }) as Partial<ProtectionDeps>;

afterEach(cleanup);
afterAll(() => {
  const missing = rows.filter((row) => !covered.has(row));
  console.log(
    `COVERED ${covered.size} OF ${rows.length}: rows 30, 35, 37 and 75-90; not run here: ${missing.join(",") || "none"}`,
  );
});

const sent = (
  operation: string,
  path: string,
  kind: string,
  timeout = 5_000,
): Launch => ({
  file: "runtime",
  args: [entry],
  shell: false,
  windowsHide: true,
  maxBuffer: 32_768,
  path,
  kind,
  operation,
  end: 5_100,
  timeout,
  env: [],
});

async function directory(create: () => Promise<boolean>) {
  try {
    return await create();
  } catch (error) {
    return error instanceof UnverifiedDirectoryCreation && "unverified";
  }
}

const enobufs = Object.assign(new Error("spawnSync ENOBUFS"), {
  code: "ENOBUFS",
});
const etimedout = Object.assign(new Error("spawnSync ETIMEDOUT"), {
  code: "ETIMEDOUT",
});

test.each<[string, string, Result, boolean]>([
  ["35 77", "nonzero status", { ...ok("private"), status: 1 }, false],
  ["77", "null status", { ...ok("private"), status: null }, false],
  ["78", "timeout error", { ...ok("private"), error: etimedout }, false],
  ["79", "stderr beside private", { ...ok("private"), stderr: "x" }, false],
  ["80", "empty output", ok(""), false],
  ["80", "malformed output", ok("unparseable"), false],
  ["80", "extra line", ok("private\nextra"), false],
  ["83", "published_unverified", ok("published_unverified"), false],
  ["85", "buffer overflow", { ...ok("private"), error: enobufs }, false],
  ["37 81", "trimmed private", ok(" \r\nprivate\r\n"), true],
])(
  "PP3 rows %s: every Windows operation launches the helper and needs a clean private marker (%s)",
  async (list, _name, result, expected) => {
    const dir = join(temp(), "dir");
    mkdirSync(dir);
    const plain = join(temp(), "plain");
    writeFileSync(plain, fileText);
    const { launches, guard } = recorder(() => result);
    const protector = guard();
    const handle = await protector.createPrivateFile(join(dir, "file"));
    await handle?.close();
    const created = await directory(() =>
      protector.createPrivateDirectory(join(dir, "new")),
    );
    expect([
      handle !== null,
      created,
      protector.protectPath(dir, "dir"),
      protector.protectDirectoryChain(dir),
      protector.createPrivateWindowsFile(join(dir, "windows")),
      protector.protectPath(plain, "file"),
    ]).toEqual([
      expected,
      frozenDirectoryOutcome(result),
      expected,
      expected,
      expected,
      expected,
    ]);
    expect(launches).toEqual([
      sent("verify", dir, "dir"),
      ...(expected ? [sent("harden-file", join(dir, "file"), "file")] : []),
      sent("create-dir", join(dir, "new"), "dir"),
      sent("verify", dir, "dir"),
      sent("verify-chain", dir, "dir"),
      sent("create-file", join(dir, "windows"), "file"),
      sent("verify", plain, "file"),
    ]);
    cover(list);
  },
  timeout,
);

test(
  "row 86: the helper keeps the hub environment except Node and Bun startup options",
  () => {
    const keys = ["NODE_OPTIONS", "node_options", "Bun_Options"];
    const saved = Object.entries(process.env).filter(([key]) =>
      startup.test(key),
    );
    const { launches, guard } = recorder(() => ok("private"));
    try {
      for (const key of keys) process.env[key] = "--require=./preload.cjs";
      expect(guard().protectPath(temp(), "dir")).toBe(true);
    } finally {
      for (const key of keys) delete process.env[key];
      for (const [key, value] of saved) process.env[key] = value;
    }
    expect(launches.map(({ env }) => env)).toEqual([[]]);
    cover("86");
  },
  timeout,
);

test(
  "row 86: odd paths travel only inside the base64 JSON request",
  async () => {
    const odd = resolve(temp(), "a [b] & 'c' \"d\" %e% $(f) `g` ü 名\nh");
    const { launches, guard } = recorder(() => ok("private"));
    const protector = guard();
    expect([
      protector.protectDirectoryChain(odd),
      protector.createPrivateWindowsFile(odd),
      await protector.createPrivateDirectory(odd),
    ]).toEqual([true, true, true]);
    expect(launches).toEqual([
      sent("verify-chain", odd, "dir"),
      sent("create-file", odd, "file"),
      sent("create-dir", odd, "dir"),
    ]);
    cover("86");
  },
  timeout,
);

test.each([
  ["exactly zero", 0],
  ["negative", 1],
])(
  "row 76: no launch when the remaining time is %s",
  async (_name, extra) => {
    const dir = temp();
    let calls = 0;
    const { launches, guard } = recorder(
      () => ok("private"),
      () => (calls++ % 2 === 0 ? 100 : 5_100 + extra),
    );
    const protector = guard();
    expect([
      protector.protectPath(dir, "dir"),
      protector.protectDirectoryChain(dir),
      protector.createPrivateWindowsFile(join(dir, "file")),
      await protector.createPrivateDirectory(join(dir, "dir")),
      await protector.createPrivateFile(join(dir, "private")),
    ]).toEqual([false, false, false, false, null]);
    expect([launches, existsSync(join(dir, "private"))]).toEqual([[], false]);
    cover("76");
  },
  timeout,
);

test(
  "rows 30 and 84: a throwing execute keeps the public catch placement",
  async () => {
    const dir = temp();
    const protector = createPathProtection({
      platform: "win32",
      execute: fail,
    });
    expect([
      protector.protectPath(dir, "dir"),
      protector.protectDirectoryChain(dir),
      await protector.createPrivateDirectory(join(dir, "dir")),
      await protector.createPrivateFile(join(dir, "file")),
    ]).toEqual([false, false, false, null]);
    expect(() => protector.createPrivateWindowsFile(join(dir, "w"))).toThrow(
      "injected",
    );
    cover("30 84");
  },
  timeout,
);

test(
  "row 90: a clean private result after the requested timeout is accepted",
  () => {
    const dir = temp();
    let now = 100;
    const { launches, guard } = recorder(
      () => {
        now = 7_000;
        return ok("private");
      },
      () => now,
    );
    expect(guard().protectPath(dir, "dir")).toBe(true);
    expect(launches).toEqual([sent("verify", dir, "dir")]);
    cover("90");
  },
  timeout,
);

test(
  "row 88: createPrivateFile's verify and harden launches share one end",
  async () => {
    const dir = temp();
    let now = -900;
    const { launches, guard } = recorder(
      () => ok("private"),
      () => (now += 1_000),
    );
    const handle = await guard().createPrivateFile(join(dir, "file"));
    await handle?.close();
    expect([handle !== null, launches]).toEqual([
      true,
      [
        sent("verify", dir, "dir", 4_000),
        sent("harden-file", join(dir, "file"), "file", 3_000),
      ],
    ]);
    cover("88");
  },
  timeout,
);

test.each<[string, string, () => Result]>([
  ["77", "status 1", () => ({ ...ok("private"), status: 1 })],
  ["77", "null status", () => ({ ...ok("private"), status: null })],
  ["83", "published_unverified", () => ok("published_unverified")],
  ["84", "thrown exception", fail],
  ["78", "uncoded error", () => ({ ...ok("private"), error: new Error("x") })],
  ["79", "newline-only stderr", () => ({ ...ok("private"), stderr: "\n" })],
])(
  "row %s: a rejected harden-file after a clean parent check returns null, closes and removes the file (%s)",
  async (list, _name, harden) => {
    const parent = temp();
    const target = join(parent, "file");
    let opened: FileHandle | undefined;
    const { launches, guard } = recorder(({ operation }) =>
      operation === "harden-file" ? harden() : ok("private"),
    );
    const file = await guard({
      statFile(handle) {
        opened = handle;
        return handle.stat({ bigint: true });
      },
    }).createPrivateFile(target);
    expect([file, launches, existsSync(target)]).toEqual([
      null,
      [sent("verify", parent, "dir"), sent("harden-file", target, "file")],
      false,
    ]);
    await expect(opened?.stat()).rejects.toThrow();
    cover(list);
  },
  timeout,
);

test.each([
  ["exactly at", 0],
  ["past", 1],
])(
  "rows 76 and 88: no harden launch once open and stat reach the shared end (%s)",
  async (_name, extra) => {
    const parent = temp();
    const target = join(parent, "file");
    let now = 100;
    const { launches, guard } = recorder(
      () => ok("private"),
      () => now,
    );
    const file = await guard({
      statFile(handle) {
        now = 5_100 + extra;
        return handle.stat({ bigint: true });
      },
    }).createPrivateFile(target);
    expect([file, launches, existsSync(target)]).toEqual([
      null,
      [sent("verify", parent, "dir")],
      false,
    ]);
    cover("76 88");
  },
  timeout,
);

test(
  "rows 77 and 79-85: real helper children refuse every unclean result",
  async () => {
    const base = temp();
    const codes: (string | undefined)[] = [];
    const protector = createPathProtection(
      withHelper(stub, {
        platform: "win32",
        execute(file, args, options) {
          const result = spawnSync(file, args, options);
          codes.push((result.error as NodeJS.ErrnoException | undefined)?.code);
          return result;
        },
      }),
    );
    const modes = [
      "exit-1",
      "stderr",
      "extra",
      "flood",
      "unverified",
      "padded",
    ];
    const results = modes.map((mode) => {
      mkdirSync(join(base, mode));
      return protector.protectPath(join(base, mode), "dir");
    });
    const created = await directory(() =>
      protector.createPrivateDirectory(join(base, "unverified")),
    );
    expect([results, created, codes]).toEqual([
      [false, false, false, false, false, true],
      "unverified",
      [
        undefined,
        undefined,
        undefined,
        "ENOBUFS",
        undefined,
        undefined,
        undefined,
      ],
    ]);
    cover("77 79 80 81 82 83 85");
  },
  timeout,
);

test.skipIf(!windows).each([
  ["before creation", "stall-before", false, "87"],
  ["after rename", "stall-after", true, "87 89"],
])(
  "stall %s: the kill ends the child near 5,000 ms, nothing changes later, and a fresh call succeeds",
  async (_name, mode, published, list) => {
    const base = temp();
    const target = join(base, mode);
    let child: Pick<SpawnSyncReturns<string>, "pid" | "status" | "error"> = {
      pid: 0,
      status: 0,
    };
    let calls = 0;
    const protector = createPathProtection(
      withHelper(stub, {
        execute(file, args, options) {
          const result = spawnSync(file, calls++ ? [entry] : args, options);
          child = calls === 1 ? result : child;
          return result;
        },
      }),
    );
    const started = performance.now();
    const result = await protector.createPrivateDirectory(target);
    const elapsed = Math.round(performance.now() - started);
    const code = (error: unknown) => (error as NodeJS.ErrnoException).code;
    console.log(
      `STALL ${mode}: ${String(result)} after ${elapsed} ms, status ${String(child.status)}, ${String(child.error)}`,
    );
    expect([result, elapsed >= 4_900 && elapsed < 6_000]).toEqual([
      false,
      true,
    ]);
    expect([child.status, code(child.error)]).toEqual([null, "ETIMEDOUT"]);
    expect([child.pid > 0, existsSync(target)]).toEqual([true, published]);
    const probePid = () => {
      try {
        process.kill(child.pid, 0);
        return "alive";
      } catch (error) {
        return code(error);
      }
    };
    expect(probePid()).toBe("ESRCH");
    await Bun.sleep(3_000);
    expect([existsSync(target), existsSync(join(target, "late"))]).toEqual([
      published,
      false,
    ]);
    expect(await protector.createPrivateDirectory(join(base, "fresh"))).toBe(
      true,
    );
    cover(list);
  },
  timeout,
);

test.skipIf(!windows)(
  "cold start: each public Windows operation launches only the helper, under 5,000 ms, under Bun and Node 24",
  async () => {
    const receipt = join(temp(), "runtimes.txt");
    process.env.FORGE_HELPER_RUNTIME_RECEIPT = receipt;
    const bun = await coldStart(temp(), wrapper);
    const node = spawnSync("node", [probe, "cold", temp(), wrapper], {
      encoding: "utf8",
      timeout: 25_000,
    });
    delete process.env.FORGE_HELPER_RUNTIME_RECEIPT;
    const samples = [...bun, ...(JSON.parse(node.stdout || "[]") as Sample[])];
    expect(readFileSync(receipt, "utf8").trim().split("\n")).toEqual(
      samples.flatMap(({ runtime, launches }) => launches.map(() => runtime)),
    );
    for (const { runtime, method, ms, launches } of samples)
      console.log(
        `COLD START ${runtime} ${method} ${ms} ms: ${launches.map(({ file, operation }) => `${file} ${operation}`).join(", ")}`,
      );
    const powershell = samples
      .flatMap(({ launches }) => launches)
      .filter(({ file }) => /powershell\.exe$/i.test(file));
    expect(powershell.length).toBe(0);
    expect([node.status, node.status === 0 ? "" : node.stderr]).toEqual([
      0,
      "",
    ]);
    const methods = [
      ["createPrivateDirectory", ["create-dir"]],
      ["protectPath dir", ["verify"]],
      ["protectDirectoryChain", ["verify-chain"]],
      ["createPrivateFile", ["verify", "harden-file"]],
      ["protectPath file", ["verify"]],
      ["createPrivateWindowsFile", ["create-file"]],
    ] as const;
    const expected = (runtime: string) =>
      methods.map(([method, operations]) => [
        runtime,
        method,
        true,
        true,
        operations.map((operation) => ({
          operation,
          file: "runtime",
          args: [wrapper],
        })),
      ]);
    expect(
      samples.map(({ runtime, method, result, ms, launches }) => [
        runtime.split(" ")[0],
        method,
        result,
        ms < 5_000,
        launches,
      ]),
    ).toEqual([...expected("bun"), ...expected("node")]);
  },
  timeout,
);

test.skipIf(!windows)(
  "row 75: a missing or relative SystemRoot refuses before any launch",
  async () => {
    const dir = join(temp(), "private");
    expect(await createPathProtection().createPrivateDirectory(dir)).toBe(true);
    const run = (value: string) =>
      JSON.parse(
        spawnSync(process.execPath, [probe, "systemroot", dir, value], {
          encoding: "utf8",
          timeout: 10_000,
        }).stdout || "null",
      ) as unknown;
    expect(["kept", "missing", "Windows"].map(run)).toEqual([
      [true, true, true, 3],
      [false, false, false, 0],
      [false, false, false, 0],
    ]);
    cover("75");
  },
  timeout,
);

test.skipIf(!windows)(
  "row 86 and T5: real children keep odd names, refuse a NUL and refuse an expired end",
  async () => {
    const reader = await windowsDirectoryCreator();
    const base = temp();
    const odd = join(base, "a [b] & 'c' %d% ^! ü 名");
    const protector = createPathProtection();
    expect([
      await protector.createPrivateDirectory(odd),
      protector.protectPath(odd, "dir"),
      await protector.createPrivateDirectory(join(base, "a\0b")),
      existsSync(join(base, "a")),
    ]).toEqual([true, true, false, false]);
    const [file, plain] = [join(odd, "file"), join(odd, "plain")];
    writeFileSync(plain, fileText);
    const before = reader.read(plain, false);
    const send = (operation: string, path: string) =>
      spawnSync(process.execPath, [entry], {
        encoding: "utf8",
        input: Buffer.from(
          JSON.stringify({
            path,
            kind: "file",
            operation,
            end: Date.now() - 1,
          }),
        ).toString("base64"),
      });
    expect(
      [send("create-file", file), send("harden-file", plain)].map(
        ({ status, stdout }) => [status, stdout],
      ),
    ).toEqual([
      [1, ""],
      [1, ""],
    ]);
    expect([existsSync(file), reader.read(plain, false)]).toEqual([
      false,
      before,
    ]);
  },
  timeout,
);
