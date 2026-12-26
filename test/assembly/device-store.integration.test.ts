import { expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, toNamespacedPath } from "node:path";
import { pathToFileURL } from "node:url";
import { windowsPrivateFiles } from "../../src/adapters/process/windows-acl.ts";
import {
  createSqliteStore,
  openDeviceRecordStore,
} from "../../src/adapters/store-sqlite/index.ts";
import { privateFileGuard } from "../../src/adapters/store-sqlite/private-files.ts";
import type { ResultEnvelope } from "../../src/generated/types.ts";
import { withCliOwnerApproval } from "../fixtures/owner-approval.mjs";

setDefaultTimeout(30_000);

const bin = resolve("dist/bin/forge.js");
const administrators = "S-1-5-32-544";
const administratorOwner = pathToFileURL(
  resolve("test/fixtures/windows-administrator-owner.mjs"),
).href;
const add = [
  "memory",
  "add",
  "--input",
  '{"level":"device","text":"Private note"}',
];
const search = ["memory", "search", "--input", '{"query":"private"}'];
const posix = process.platform !== "win32";
const canChangeOwner =
  process.platform === "linux" &&
  (process.geteuid?.() === 0 ||
    process.env.GITHUB_ACTIONS === "true" ||
    spawnSync("sudo", ["-n", "true"], { timeout: 10_000 }).status === 0);

function fixture() {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "forge-device-store-")));
  const root = join(work, "project");
  const device = join(work, "device");
  const records = join(device, "records.sqlite");
  mkdirSync(join(root, ".forge"), { recursive: true });
  writeFileSync(
    join(root, ".forge/config.yaml"),
    "blocks:\n  memory: {}\n  work: {}\n",
  );

  function invoke(
    args: string[],
    deviceRoot: string | null = device,
    preload?: string,
    userProfile?: string,
  ) {
    const nodeArgs = preload ? ["--import", preload] : [];
    const reply = spawnSync("node", [...nodeArgs, bin, ...args], {
      cwd: root,
      env: {
        ...process.env,
        FORGE_DEVICE_ROOT: deviceRoot ?? undefined,
        FORGE_SESSION: "device-store-test",
        ...(userProfile ? { USERPROFILE: userProfile } : {}),
      },
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true,
    });
    if (reply.error) throw reply.error;
    if (preload && !reply.stdout)
      throw new Error(
        "Windows owner fixture requires Administrators as an owner-capable token group",
        { cause: reply.stderr.trim() },
      );
    const result = JSON.parse(reply.stdout) as ResultEnvelope;
    expect(reply.status, reply.stderr).toBe(result.ok ? 0 : 1);
    return { result, stdout: reply.stdout, stderr: reply.stderr };
  }

  function call(args: string[], deviceRoot = device): ResultEnvelope {
    return invoke(args, deviceRoot).result;
  }

  return {
    work,
    root,
    device,
    records,
    call,
    invoke,
    initGit: () =>
      execFileSync("git", ["init", "--quiet", root], { timeout: 10_000 }),
    reinit: withCliOwnerApproval((args: string[], _expected: number) =>
      call(args),
    ),
    close: () => rmSync(work, { recursive: true, force: true }),
  };
}

function expectRefused(
  reply: { result: ResultEnvelope; stdout: string; stderr: string },
  path: string,
  message = "Device record store could not be opened; Use a private local device directory outside Git work trees",
) {
  const { result, stdout, stderr } = reply;
  expect(result).toMatchObject({
    ok: false,
    error: {
      code: "UNAVAILABLE",
      retry: "never",
      message,
    },
  });
  const escaped = JSON.stringify(path).slice(1, -1);
  expect(JSON.stringify(result).includes(escaped)).toBe(false);
  expect(stdout.includes(path) || stdout.includes(escaped)).toBe(false);
  expect(stderr.includes(path) || stderr.includes(escaped)).toBe(false);
}

for (const { entry, loose, privateMode } of [
  { entry: "records", loose: 0o644, privateMode: 0o600 },
  { entry: "device", loose: 0o755, privateMode: 0o700 },
] as const)
  test.skipIf(!posix)(
    `opening existing device records tightens the ${entry} mode`,
    () => {
      const f = fixture();
      try {
        expect(f.call(add)).toMatchObject({ ok: true });
        chmodSync(f[entry], loose);
        expect(f.call(search)).toMatchObject({
          ok: true,
          result: { matched: 1 },
        });
        expect(statSync(f[entry]).mode & 0o777).toBe(privateMode);
      } finally {
        f.close();
      }
    },
  );

test.skipIf(!canChangeOwner)(
  "a foreign-owned device record file is refused without changing its mode",
  () => {
    const f = fixture();
    try {
      expect(f.call(add)).toMatchObject({ ok: true });
      chmodSync(f.records, 0o644);
      const owner = process.geteuid?.() === 0 ? "65534" : "0";
      const args = [owner, f.records];
      if (owner === "0")
        execFileSync("sudo", ["-n", "chown", ...args], { timeout: 10_000 });
      else execFileSync("chown", args, { timeout: 10_000 });
      expect(statSync(f.records).uid).toBe(Number(owner));
      expectRefused(f.invoke(search), f.device);
      expect(statSync(f.records).mode & 0o777).toBe(0o644);
    } finally {
      f.close();
    }
  },
);

test.skipIf(posix)(
  "Windows refuses an other-writable ancestor before creating the device root",
  () => {
    const f = fixture();
    const native = windowsPrivateFiles();
    const child = join(f.work, "private");
    const missing = join(child, "missing");
    const device = join(missing, "device");
    try {
      mkdirSync(child);
      native.protect(child, `D:P(A;OICI;FA;;;${native.sid})`);
      for (const [rights, reason] of [
        ["FW", "write to the folder"],
        ["0x40", "delete child entries"],
        ["0x100", "change folder attributes"],
      ] as const) {
        native.protect(
          f.work,
          `D:P(A;OICI;FA;;;${native.sid})(A;;${rights};;;AU)`,
        );
        expectRefused(
          f.invoke(add, device),
          f.work,
          `Device record store refused an unsafe Windows ancestor: ${join("..", "..", "..")} (relative to the device root). Other accounts can ${reason}; Choose a folder outside Git work trees, such as one in your user folder, where only you, Administrators and SYSTEM can change each parent. Check each parent with icacls <folder>`,
        );
        expect(existsSync(missing)).toBe(false);
      }
    } finally {
      f.close();
    }
  },
);

test.skipIf(posix)(
  "Windows creates a store in the default USERPROFILE layout",
  () => {
    const f = fixture();
    const profile = join(f.work, "profile");
    const native = windowsPrivateFiles();
    try {
      mkdirSync(profile);
      native.protect(
        profile,
        `D:P(A;OICI;FA;;;${native.sid})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`,
      );
      expect(f.invoke(add, null, undefined, profile).result).toMatchObject({
        ok: true,
      });
      expect(existsSync(join(profile, ".forge", "records.sqlite"))).toBe(true);
    } finally {
      f.close();
    }
  },
);

test.skipIf(posix)(
  "Windows creates and reads device records owned by the token's default owner group",
  () => {
    const f = fixture();
    const native = windowsPrivateFiles();
    try {
      expect(f.invoke(add, f.device, administratorOwner).result).toMatchObject({
        ok: true,
      });
      expect(native.owner(f.device)).toBe(administrators);
      expect(native.owner(f.records)).toBe(administrators);
      const acls = [native.read(f.device), native.read(f.records)];
      expect(
        f.invoke(search, f.device, administratorOwner).result,
      ).toMatchObject({
        ok: true,
        result: { matched: 1 },
      });
      expect([native.read(f.device), native.read(f.records)]).toEqual(acls);
    } finally {
      f.close();
    }
  },
);

test.skipIf(posix)(
  "Windows holds the verified device directory open until SQLite connects",
  async () => {
    const f = fixture();
    const relocated = join(f.work, "relocated");
    const security = privateFileGuard(windowsPrivateFiles(), {
      verifyOnly: true,
    });
    try {
      expect(f.call(add).ok).toBe(true);
      const steps: string[] = [];
      const result = await createSqliteStore(
        f.device,
        {
          security,
          step(step) {
            if (step !== "identity-checked" && step !== "connected") return;
            steps.push(step);
            expect(() => renameSync(f.device, relocated)).toThrow();
          },
        },
        true,
      ).open({ path: f.records, readOnly: true });
      expect(result).toMatchObject({ ok: true });
      expect(steps).toEqual(["identity-checked", "connected"]);
      if (result.ok) await result.handle.close();
      renameSync(f.device, relocated);
    } finally {
      f.close();
    }
  },
);

for (const entry of ["device", "records"] as const)
  test.skipIf(posix)(
    `Windows refuses a device store with a foreign-owned ${entry}`,
    () => {
      const f = fixture();
      const native = windowsPrivateFiles();
      const setOwner = (sid: string) =>
        execFileSync("icacls.exe", [f[entry], "/setowner", "*" + sid], {
          windowsHide: true,
          timeout: 10_000,
        });
      try {
        expect(f.call(add).ok).toBe(true);
        expect(f.call(search).ok).toBe(true);
        expect(native.owner(f[entry])).toBe(native.sid);
        const acl = native.read(f[entry]);
        const foreign = "S-1-5-32-544";
        setOwner(foreign);
        try {
          expect(native.owner(f[entry])).toBe(foreign);
          expect(native.read(f[entry])).toBe(acl);
          expectRefused(f.invoke(search), f.device);
          expectRefused(f.invoke(add), f.device);
          expect(native.owner(f[entry])).toBe(foreign);
          expect(native.read(f[entry])).toBe(acl);
        } finally {
          setOwner(native.sid);
        }
        expect(f.call(search).ok).toBe(true);
      } finally {
        f.close();
      }
    },
  );

test("a device root inside a checkout is refused before the records directory is created", () => {
  const f = fixture();
  try {
    f.initGit();
    symlinkSync(f.root, f.device, "junction");
    const nested = join(f.device, "nested", "device");
    expectRefused(f.invoke(add, nested), f.work);
    expect(existsSync(join(f.root, "nested"))).toBe(false);
  } finally {
    f.close();
  }
});

test.skipIf(!posix)(
  "a symlinked records.sqlite is refused without changing its target",
  () => {
    const f = fixture();
    try {
      const target = join(f.root, "target.sqlite");
      mkdirSync(f.device, { mode: 0o700 });
      writeFileSync(target, "", { mode: 0o644 });
      chmodSync(target, 0o644);
      symlinkSync(target, f.records);
      expectRefused(f.invoke(add), f.device);
      expect(lstatSync(f.records).isSymbolicLink()).toBe(true);
      expect(statSync(target).mode & 0o777).toBe(0o644);
      expect(readFileSync(target)).toHaveLength(0);
    } finally {
      f.close();
    }
  },
);

test.skipIf(!posix)(
  "an existing store under a parent that permits directory replacement is refused",
  () => {
    const f = fixture();
    try {
      expect(f.call(add)).toMatchObject({ ok: true });
      chmodSync(f.work, 0o777);
      expectRefused(f.invoke(search), f.device);
    } finally {
      f.close();
    }
  },
);

test.skipIf(!posix)(
  "an other-writable ancestor is refused before the device root is created",
  () => {
    const f = fixture();
    try {
      const parent = join(f.work, "private");
      mkdirSync(parent, { mode: 0o700 });
      chmodSync(f.work, 0o777);
      const device = join(parent, "device");
      expectRefused(f.invoke(add, device), device);
      expect(existsSync(device)).toBe(false);
    } finally {
      f.close();
    }
  },
);

for (const failure of ["Dropbox filesystem", "invalid SQLite file"] as const)
  test(`a ${failure} refusal keeps the device path out of the envelope and streams`, () => {
    const f = fixture();
    try {
      const device =
        failure === "Dropbox filesystem"
          ? join(f.work, "Dropbox", "device")
          : f.device;
      if (failure === "invalid SQLite file") {
        expect(f.call(add)).toMatchObject({ ok: true });
        writeFileSync(f.records, "invalid SQLite header".repeat(16));
      }
      expectRefused(f.invoke(add, device), device);
    } finally {
      f.close();
    }
  });

test("a fresh device store opens and project stores still work inside a checkout", () => {
  const f = fixture();
  try {
    f.initGit();
    expect(f.call(add)).toMatchObject({ ok: true });
    expect(existsSync(f.records)).toBe(true);
    if (posix) {
      expect(statSync(f.device).mode & 0o777).toBe(0o700);
      expect(statSync(f.records).mode & 0o777).toBe(0o600);
    }
    expect(f.reinit(["store", "reinit"])).toMatchObject({ ok: true });
    expect(existsSync(join(f.root, ".forge", "state.sqlite"))).toBe(true);
  } finally {
    f.close();
  }
});

test.skipIf(posix)(
  "Windows refuses the unsafe real parent of a subst drive",
  () => {
    const f = fixture();
    const native = windowsPrivateFiles();
    const target = join(f.work, "target");
    const drive = ["Z:", "Y:", "X:", "W:"].find(
      (letter) => !existsSync(`${letter}\\`),
    );
    expect(drive).toBeDefined();
    let mapped = false;
    try {
      mkdirSync(target);
      native.protect(target, `D:P(A;OICI;FA;;;${native.sid})`);
      native.protect(f.work, `D:P(A;OICI;FA;;;${native.sid})(A;;FW;;;AU)`);
      execFileSync("subst.exe", [drive!, target], {
        windowsHide: true,
        timeout: 10_000,
      });
      mapped = true;
      expectRefused(
        f.invoke(add, join(`${drive}\\`, "device")),
        f.work,
        `Device record store refused an unsafe Windows ancestor: ${join("..", "..")} (relative to the device root). Other accounts can write to the folder; Choose a folder outside Git work trees, such as one in your user folder, where only you, Administrators and SYSTEM can change each parent. Check each parent with icacls <folder>`,
      );
      expect(existsSync(join(target, "device"))).toBe(false);
    } finally {
      if (mapped)
        execFileSync("subst.exe", [drive!, "/D"], {
          windowsHide: true,
          timeout: 10_000,
        });
      f.close();
    }
  },
);

test.skipIf(posix)(
  "Windows inspects the trailing-space folder rather than its sibling",
  () => {
    const f = fixture();
    const native = windowsPrivateFiles();
    const sibling = join(f.work, "sibling");
    const spaced = toNamespacedPath(`${sibling} `);
    try {
      mkdirSync(sibling);
      mkdirSync(spaced);
      native.protect(spaced, `D:P(A;OICI;FA;;;${native.sid})`);
      execFileSync("icacls.exe", [spaced, "/setowner", `*${native.sid}`], {
        windowsHide: true,
        timeout: 10_000,
      });
      execFileSync("icacls.exe", [sibling, "/setowner", "*S-1-5-32-544"], {
        windowsHide: true,
        timeout: 10_000,
      });
      expect(native.owner(spaced)).toBe(native.sid);
      const folder = native.inspectDirectory!(spaced);
      try {
        expect(folder.owner).toBe(native.sid);
        expect(folder.realPath.endsWith("sibling ")).toBe(true);
        expect(native.owner(spaced)).toBe(folder.owner);
        expect(native.owner(sibling)).toBe(administrators);
        expect(folder.descriptor).toBe(native.read(spaced));
      } finally {
        folder.close();
      }
      const security = privateFileGuard(native);
      const checked = security.inspectDeviceDirectory!(spaced);
      try {
        expect(checked.safe(false, false)).toBe(true);
      } finally {
        checked.close();
      }
    } finally {
      f.close();
    }
  },
);

for (const fault of [
  "native init",
  "owner read",
  "permission read",
  "final path",
])
  test.skipIf(posix)(
    `Windows returns unavailable for a ${fault} failure`,
    async () => {
      const f = fixture();
      try {
        const result = await openDeviceRecordStore(f.records, false, () => {
          if (fault === "native init") throw new Error(fault);
          return {
            directory() {},
            file() {},
            inspectDeviceDirectory() {
              throw new Error(fault);
            },
          };
        });
        expect(result).toMatchObject({
          ok: false,
          unavailable: { reason: "Device record store could not be opened" },
        });
        expect(existsSync(f.device)).toBe(false);
      } finally {
        f.close();
      }
    },
  );

test.skipIf(posix)("Windows opens a safe subst mapping", () => {
  const f = fixture();
  const native = windowsPrivateFiles();
  const target = join(f.work, "target");
  const drive = ["Z:", "Y:", "X:", "W:"].find(
    (letter) => !existsSync(`${letter}\\`),
  );
  expect(drive).toBeDefined();
  let mapped = false;
  try {
    mkdirSync(target);
    native.protect(target, `D:P(A;OICI;FA;;;${native.sid})`);
    execFileSync("subst.exe", [drive!, target], {
      windowsHide: true,
      timeout: 10_000,
    });
    mapped = true;
    expect(f.invoke(add, join(`${drive}\\`, "device")).result).toMatchObject({
      ok: true,
    });
    expect(f.invoke(search, join(`${drive}\\`, "device")).result).toMatchObject(
      { ok: true, result: { matched: 1 } },
    );
  } finally {
    if (mapped)
      execFileSync("subst.exe", [drive!, "/D"], {
        windowsHide: true,
        timeout: 10_000,
      });
    f.close();
  }
});

for (const suffix of [" ", "."])
  test.skipIf(posix)(
    `Windows refuses unsafe literal device${suffix} beside a trusted sibling in Bun and Node`,
    async () => {
      const f = fixture();
      const native = windowsPrivateFiles();
      const literal = toNamespacedPath(`${f.device}${suffix}`);
      try {
        mkdirSync(f.device);
        native.protect(f.device, `D:P(A;OICI;FA;;;${native.sid})`);
        execFileSync(
          "node",
          ["-e", "require('node:fs').mkdirSync(process.argv[1])", literal],
          { windowsHide: true, timeout: 10_000 },
        );
        native.protect(literal, `D:P(A;OICI;FA;;;${native.sid})(A;;FW;;;AU)`);
        expectRefused(f.invoke(add, literal), f.work);
        const result = await openDeviceRecordStore(
          join(literal, "records.sqlite"),
          false,
          () => privateFileGuard(native, { requireOwner: "device" }),
        );
        expect(result).toMatchObject({
          ok: false,
          unavailable: { reason: "Device record store could not be opened" },
        });
        expect(existsSync(f.records)).toBe(false);
      } finally {
        execFileSync(
          "node",
          [
            "-e",
            "require('node:fs').rmSync(process.argv[1],{recursive:true,force:true})",
            literal,
          ],
          { windowsHide: true, timeout: 10_000 },
        );
        f.close();
      }
    },
  );
