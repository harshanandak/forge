import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  statSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalState } from "../../src/assembly/state.ts";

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
