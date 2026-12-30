import { LocalState } from "../../src/assembly/state.ts";
import { windowsPrivateFiles } from "../../src/adapters/process/windows-acl.ts";
import { privateFileGuard } from "../../src/adapters/store-sqlite/private-files.ts";
import { isDoctorCommand } from "../../src/assembly/doctor-command.ts";
import { daemonEndpoint } from "../../src/assembly/daemon-protocol.ts";
import { daemonLaunchMarkerPath } from "../../src/assembly/daemon-files.ts";
import {
  doctor,
  doctorShareFailureMessage,
} from "../../src/assembly/doctor.ts";
import type { ProcessPort } from "../../src/ports/process.ts";
import { withCliOwnerApproval } from "../fixtures/owner-approval.mjs";
import type { ResultEnvelope } from "../../src/generated/types.ts";

import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  readFileSync,
  symlinkSync,
  realpathSync,
  writeFileSync,
  statSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  mkdirSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

test("doctor routing skips input values and recognizes only the command", () => {
  expect(isDoctorCommand(["--input", "{}", "doctor"])).toBe(true);
  expect(isDoctorCommand(["--input={}", "doctor"])).toBe(true);
  expect(isDoctorCommand(["--json", "doctor"])).toBe(true);
  expect(isDoctorCommand(["doctor.run"])).toBe(true);
  expect(isDoctorCommand(["--input", "doctor", "issue"])).toBe(false);
}, 5000);

test("doctor exits after its MCP probe without writing project or device state", () => {
  const root = mkdtempSync(
    join(process.platform === "linux" ? "/var/tmp" : tmpdir(), "doctor-"),
  );
  try {
    const env = { ...process.env };
    for (const key of [
      "HOME",
      "USERPROFILE",
      "FORGE_HOME",
      "FORGE_DEVICE_ROOT",
      "XDG_CONFIG_HOME",
    ]) {
      env[key] = join(root, key);
      mkdirSync(env[key], { mode: 0o700 });
    }
    const before = readdirSync(root, { recursive: true });
    const child = spawnSync(
      "node",
      [resolve("bin/forge.ts"), "doctor", "--json"],
      { cwd: root, env, encoding: "utf8", timeout: 26000 },
    );
    expect(child.error).toBeUndefined();
    expect(readdirSync(root, { recursive: true })).toEqual(before);
    expect(JSON.parse(child.stdout)).toMatchObject({
      op: "doctor.run",
      result: { checks: { mcp: { status: "pass" } } },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

test("doctor preserves every initialized project and device file byte for byte", () => {
  const sandbox = mkdtempSync(
    join(process.platform === "linux" ? "/var/tmp" : tmpdir(), "doctor-init-"),
  );
  try {
    const cwd = join(sandbox, "project");
    mkdirSync(cwd);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      FORGE_SESSION: "doctor-test",
      FORGE_DAEMON: "0",
    };
    for (const key of [
      "HOME",
      "USERPROFILE",
      "FORGE_HOME",
      "FORGE_DEVICE_ROOT",
      "XDG_CONFIG_HOME",
    ]) {
      env[key] = join(sandbox, key);
      mkdirSync(env[key], { mode: 0o700 });
    }
    const run = (args: string[]) => {
      const result = spawnSync(
        "node",
        [resolve("dist/bin/forge.js"), ...args, "--json"],
        { cwd, env, encoding: "utf8", timeout: 26000 },
      );
      expect(result.error).toBeUndefined();
      return JSON.parse(result.stdout) as ResultEnvelope;
    };
    expect(withCliOwnerApproval(run)(["project", "init"])).toMatchObject({
      ok: true,
    });
    writeFileSync(
      join(cwd, ".forge", "config.yaml"),
      "schemaVersion: forge.config/1\nblocks:\n  work:\n    source:\n      builtin: forge/work\n",
    );
    expect(run(["issue", "create", "--title", "Fixture"])).toMatchObject({
      ok: true,
    });
    delete env.FORGE_DAEMON;
    const snapshot = () =>
      readdirSync(sandbox, { recursive: true, encoding: "utf8" })
        .sort()
        .map((name) => {
          const path = join(sandbox, name);
          return [
            name,
            statSync(path).mode,
            statSync(path).isDirectory() ? null : readFileSync(path),
          ];
        });
    const before = snapshot();
    const { keyPath } = daemonEndpoint(env.FORGE_DEVICE_ROOT!);
    for (const args of [["doctor"], ["--input", "{}", "doctor"]]) {
      const result = run(args);
      expect(existsSync(daemonLaunchMarkerPath(keyPath))).toBe(false);
      expect(existsSync(keyPath)).toBe(false);
      expect(snapshot()).toEqual(before);
      expect(result).toMatchObject({
        op: "doctor.run",
        result: { checks: { mcp: { status: "pass" } } },
      });
    }
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}, 30000);

const found = Bun.which("node");
if (!found) throw new Error("Node runtime required on PATH for disk scenarios");
const node: string = found;

for (const [scenario, expected] of [
  ["linked device on a disk at 95 percent", "failed"],
  ["linked project on a disk at 95 percent", "failed"],
  ["missing device uses its nearest existing parent", "failed"],
  ["failed lookup leaves disk unfinished", "not finished"],
  ["macOS data volume is full without a matching path prefix", "failed"],
  ["zero usable blocks leave disk unfinished", "not finished"],
  ["nonfinite block counts leave disk unfinished", "not finished"],
  ["hung lookup leaves disk unfinished", "not finished"],
] as const) {
  test.skipIf(process.platform === "win32")(
    scenario,
    async () => {
      const base = realpathSync(
        mkdtempSync(
          join(
            process.platform === "linux" ? "/var/tmp" : tmpdir(),
            "doctor-links-",
          ),
        ),
      );
      try {
        const full = join(base, "full");
        const link = join(base, "link");
        mkdirSync(full);
        symlinkSync(
          scenario.startsWith("failed") ? join(base, "dangling") : full,
          link,
          "dir",
        );
        const project = scenario.startsWith("linked project") ? link : base;
        const device =
          project === link || scenario.startsWith("macOS")
            ? base
            : scenario.startsWith("missing")
              ? join(link, "missing", "device")
              : link;
        const stub = `
          const disk = require("node:fs");
          disk.statfsSync = path => {
            if (process.env.CASE.startsWith("zero")) return {blocks:0,bfree:0,bavail:0};
            if (process.env.CASE.startsWith("nonfinite")) return {blocks:100,bfree:10,bavail:Infinity};
            return process.env.CASE.startsWith("macOS") || disk.realpathSync.native(path) === process.env.FULL
              ? {blocks:1000,bfree:59,bavail:59}
              : {blocks:100,bfree:90,bavail:90};
          };
        `;
        let lookupExit: number | null | undefined;
        const port: ProcessPort = {
          capability: "forge.process/v1",
          resolve: (path) => ({ kind: "resolved", path }),
          run({ path }, args, opts) {
            const lookup = args[0] === "-e";
            const timedOut = lookup && scenario.startsWith("hung");
            const child =
              lookup && !timedOut
                ? spawnSync(node, ["-e", stub + args[1], ...args.slice(2)], {
                    encoding: "utf8",
                    timeout: opts.timeoutMs,
                    env: { ...opts.env, CASE: scenario, FULL: full },
                    cwd: opts.cwd,
                  })
                : undefined;
            if (child) lookupExit = child.status;
            return Promise.resolve({
              stdout: path.endsWith("/df")
                ? "Filesystem 1024-blocks Used Available Capacity Mounted on\nroot 100 10 90 10% /\nvolume 100 95 5 95% " +
                  (scenario.startsWith("macOS") ? "/System/Volumes/Data" : full)
                : (child?.stdout ?? ""),
              stderr: "",
              exitCode: child ? child.status : 0,
              timedOut,
              signal: null,
              truncated: false,
              durationMs: 0,
            });
          },
        };
        const result = await doctor(
          port,
          project,
          device,
          scenario.startsWith("macOS") ? "darwin" : process.platform,
        );
        if (scenario.startsWith("hung")) expect(lookupExit).toBeUndefined();
        else expect(lookupExit).toBe(expected === "failed" ? 0 : 1);
        expect(result.result).toMatchObject({
          checks: { disk: { status: expected } },
        });
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    },
    10000,
  );
}

test.skipIf(process.platform !== "win32")(
  "doctor --share leaves three-grant folders intact and saves once in a private Windows folder",
  () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "doctor-private-")));
    try {
      const native = windowsPrivateFiles();
      const home = join(base, "synthetic-home");
      const cwd = join(base, "project");
      mkdirSync(home);
      mkdirSync(cwd);
      const user = `D:P(A;OICI;FA;;;${native.sid})`;
      const three = user + "(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)";
      native.protect(home, three);
      const run = (file: string) => {
        const child = spawnSync(
          node,
          [resolve("bin/forge.ts"), "doctor", "--share", file, "--json"],
          {
            cwd,
            windowsHide: true,
            env: {
              ...process.env,
              HOME: home,
              USERPROFILE: home,
              FORGE_DEVICE_ROOT: join(base, "device"),
              FORGE_HOME: join(base, "forge-home"),
              XDG_CONFIG_HOME: join(base, "config"),
            },
            encoding: "utf8",
            timeout: 26000,
          },
        );
        expect(child.error).toBeUndefined();
        return {
          status: child.status,
          reply: JSON.parse(child.stdout) as ResultEnvelope,
        };
      };
      const refused = (file: string) => {
        const { status, reply } = run(file);
        expect(status).toBe(1);
        expect(reply).toMatchObject({
          ok: false,
          error: {
            code: "DOCTOR_SHARE_FAILED",
            message: doctorShareFailureMessage("win32"),
          },
        });
      };
      for (const kind of ["inherited", "explicit"]) {
        const folder = join(home, kind);
        mkdirSync(folder);
        if (kind === "explicit") native.protect(folder, three);
        expect(native.read(folder).includes("ID;")).toBe(kind === "inherited");
        const before = [native.owner(folder), native.read(folder)];
        refused(join(folder, "health-new.json"));
        expect(readdirSync(folder)).toEqual([]);
        expect([native.owner(folder), native.read(folder)]).toEqual(before);
      }
      const reports = join(home, "ForgeReports");
      mkdirSync(reports);
      native.protect(reports, user);
      const file = join(reports, "health-new.json");
      const { reply } = run(file);
      expect(reply.result).toMatchObject({
        share: expect.stringContaining("Saved health-new.json") as string,
      });
      privateFileGuard(native, { requireOwner: true, verifyOnly: true }).file(
        file,
      );
      const bytes = readFileSync(file);
      const text = bytes.toString("utf8");
      expect(JSON.parse(text)).toMatchObject({
        status: reply.status,
        result: { checks: { mcp: { status: "pass" } } },
      });
      expect(text).not.toMatch(
        /doctor-private-|synthetic-home|health-new\.json/i,
      );
      refused(file);
      expect(readFileSync(file)).toEqual(bytes);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  },
  120000,
);

test("doctor --share saves a local copy and names it only in the CLI response", () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "doctor-share-")));
  try {
    if (process.platform === "win32")
      privateFileGuard(windowsPrivateFiles(), { requireOwner: true }).directory(
        cwd,
        true,
      );
    const file = join(cwd, "health.json");
    const child = spawnSync(
      "node",
      [resolve("bin/forge.ts"), "doctor", "--share", "health.json", "--json"],
      {
        cwd,
        windowsHide: true,
        env: {
          ...process.env,
          HOME: cwd,
          USERPROFILE: cwd,
          FORGE_DEVICE_ROOT: join(cwd, "device"),
          FORGE_HOME: join(cwd, "home"),
        },
        encoding: "utf8",
        timeout: 26000,
      },
    );
    expect(child.error).toBeUndefined();
    const reply = JSON.parse(child.stdout) as ResultEnvelope;
    expect(reply.result).toMatchObject({
      share:
        "Saved health.json. Nothing was uploaded. Read the report before sending it.",
    });
    expect(JSON.stringify(reply.result)).not.toContain("doctor-share-");
    const text = readFileSync(file, "utf8");
    expect(text).not.toContain(file);
    expect(JSON.parse(text)).toMatchObject({
      status: reply.status,
      result: { checks: { mcp: { status: "pass" } } },
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30000);

test("doctor reports only the relative config label and genuine YAML coordinates", () => {
  const cwd = realpathSync(
    mkdtempSync(join(tmpdir(), "doctor-secret-project-")),
  );
  try {
    mkdirSync(join(cwd, ".forge"));
    for (const [source, location] of [
      ["blocks: [private-value, }", true],
      ["blocks: private-value", false],
    ] as const) {
      const file = join(cwd, ".forge", "config.yaml");
      writeFileSync(file, source);
      const child = spawnSync(
        "node",
        [resolve("bin/forge.ts"), "doctor", "--json"],
        {
          cwd,
          env: { ...process.env, FORGE_DEVICE_ROOT: join(cwd, "missing") },
          encoding: "utf8",
          timeout: 26000,
        },
      );
      expect(child.error).toBeUndefined();
      expect(child.status).toBe(1);
      const report = JSON.parse(child.stdout) as {
        error: { repair: string };
        result: { checks: { settings: { detail: string } } };
      };
      expect(report).toMatchObject({
        status: "FAIL",
        error: { reconcileWith: "config.show" },
        result: { checks: { settings: { status: "failed" } } },
      });
      expect(report.error.repair).toContain("forge config show");
      const detail = report.result.checks.settings.detail;
      if (location)
        expect(detail).toMatch(
          /^\.forge\/config\.yaml, line 1, column [0-9]+$/,
        );
      else expect(detail).toBe(".forge/config.yaml");
      expect(child.stdout + child.stderr).not.toMatch(
        /private-value|doctor-secret-project-/,
      );
      expect(readFileSync(file, "utf8")).toBe(source);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 60000);

test("doctor recognizes a pending up approval before the first device record", async () => {
  const root = realpathSync(
    mkdtempSync(
      join(process.platform === "linux" ? "/var/tmp" : tmpdir(), "doctor-up-"),
    ),
  );
  const device = join(root, "device");
  const run = (op: string) => {
    const result = spawnSync("node", [resolve("bin/forge.ts"), op, "--json"], {
      cwd: root,
      encoding: "utf8",
      timeout: 26000,
      windowsHide: true,
      env: {
        ...process.env,
        HOME: root,
        USERPROFILE: root,
        FORGE_HOME: join(root, "home"),
        FORGE_DEVICE_ROOT: device,
        FORGE_DAEMON: "0",
        FORGE_SESSION: "doctor-up",
      },
    });
    expect(result.error).toBeUndefined();
    return { code: result.status, value: JSON.parse(result.stdout) as unknown };
  };
  try {
    mkdirSync(join(root, ".forge"));
    writeFileSync(
      join(root, ".forge", "config.yaml"),
      "schemaVersion: forge.config/1\nblocks: {}\n",
    );
    expect(run("doctor")).toMatchObject({ code: 0 });
    expect(run("up")).toMatchObject({
      code: 1,
      value: { error: { code: "APPROVAL_REQUIRED" } },
    });
    const snapshot = () =>
      readdirSync(device)
        .sort()
        .map((name) => {
          const path = join(device, name);
          return [name, statSync(path).mtimeMs, readFileSync(path)];
        });
    const before = snapshot();
    for (let i = 0; i < 2; i++) {
      expect(run("doctor")).toMatchObject({
        code: 0,
        value: {
          result: {
            checks: {
              storage: {
                detail:
                  "Device records uninitialized, writes untested. Run forge up to continue setup.",
              },
            },
          },
        },
      });
      expect(snapshot()).toEqual(before);
    }
    const trust = join(device, "trust.sqlite");
    const original = readFileSync(trust);
    for (const content of ["damaged", ""]) {
      writeFileSync(trust, content);
      const damaged = snapshot();
      expect(run("doctor")).toMatchObject({
        code: 2,
        value: { error: { code: "UNAVAILABLE" } },
      });
      expect(snapshot()).toEqual(damaged);
    }
    writeFileSync(trust, original);
    const state = LocalState.deviceRecords(device);
    try {
      const owner = await state.open(true);
      owner!
        .client("forge/work", { kind: "agent", id: "doctor-test" })
        .put("first", { written: true }, { expectRevision: 0 });
    } finally {
      await state.close();
    }
    expect(run("doctor")).toMatchObject({
      code: 0,
      value: { result: { checks: { storage: { status: "pass" } } } },
    });
    for (const content of ["damaged", ""]) {
      writeFileSync(join(device, "records.sqlite"), content);
      const damaged = snapshot();
      expect(run("doctor")).toMatchObject({
        code: 2,
        value: { error: { code: "UNAVAILABLE" } },
      });
      expect(snapshot()).toEqual(damaged);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 240000);
