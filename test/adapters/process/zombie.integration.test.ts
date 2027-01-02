import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  darwinProcessIdentity,
  linuxProcessIdentity,
  processIsGone,
  processStartTime,
} from "../../../src/adapters/process/resolve.ts";

test("Linux state follows the final parenthesis even with embedded state text", () => {
  const stat = (state: string) =>
    `123 (a ) Z b) ${state} ${"0 ".repeat(18)}42 0`;
  expect(linuxProcessIdentity(stat("S"))).toBe("linux-starttime-v1:42");
  for (const state of ["Z", "X"])
    expect(linuxProcessIdentity(stat(state))).toBeNull();
}, 1000);

test("Mac live states preserve the stored UTC start identity", () => {
  for (const state of ["S", "Ss", "R+"])
    expect(
      darwinProcessIdentity(`  ${state}    Mon Jan  5 01:02:03 2026\n`),
    ).toBe("darwin-lstart-utc-v1:2026-01-05T01:02:03.000Z");
  expect(darwinProcessIdentity("S Mon Jan 12 01:02:03 2026")).toBe(
    "darwin-lstart-utc-v1:2026-01-12T01:02:03.000Z",
  );
}, 1000);

test("Mac zombies are gone even without a usable start time", () => {
  for (const row of ["Z Mon Jan 12 01:02:03 2026", "Z+ odd", "Z"])
    expect(darwinProcessIdentity(row)).toBeNull();
}, 1000);

test("unreadable Mac process output leaves identity unknown", () => {
  for (const row of ["", "garbage", "S bad", "R+ 2026-01-12"])
    expect(darwinProcessIdentity(row)).toBeUndefined();
}, 1000);

test.skipIf(process.platform !== "linux")(
  "an exited child is gone before its parent reaps it",
  async () => {
    const parent = spawn("node", [
      "-e",
      `
    const fs = require("node:fs");
    const child = require("node:child_process").spawn("/bin/true");
    const wait = new Int32Array(new SharedArrayBuffer(4));
    for (let i = 0; i < 200; i++) {
      const fields = fs.readFileSync("/proc/" + child.pid + "/stat", "utf8").split(" ");
      if (fields[2] === "Z") {
        fs.writeSync(1, child.pid + ":" + fields[21]);
        Atomics.wait(wait, 0, 0, 1500);
        break;
      }
      Atomics.wait(wait, 0, 0, 5);
    }
  `,
    ]);
    const exit = once(parent, "exit");
    try {
      const data: unknown = (await once(parent.stdout, "data"))[0];
      const [pid, ticks] = String(data).split(":");
      process.kill(Number(pid), 0);
      expect(processIsGone(Number(pid), "linux-starttime-v1:" + ticks)).toBe(
        true,
      );
      expect(processStartTime(Number(pid))).toBeUndefined();
      process.kill(Number(pid), 0);
    } finally {
      await exit;
    }
  },
  5000,
);

test.skipIf(process.platform !== "darwin")(
  "an exited Mac child is gone before its parent reaps it",
  async () => {
    const parent = spawn("node", [
      "-e",
      `
    const { spawn, spawnSync } = require("node:child_process");
    const child = spawn("/usr/bin/true");
    for (let i = 0; i < 100; i++) {
      const args = ["-p", String(child.pid), "-o", "state="];
      if (spawnSync("/bin/ps", args, { encoding: "utf8" }).stdout.trim().startsWith("Z")) {
        require("node:fs").writeSync(1, String(child.pid));
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
        break;
      }
    }
  `,
    ]);
    const exit = once(parent, "exit");
    try {
      const pid = Number((await once(parent.stdout, "data"))[0]);
      process.kill(pid, 0);
      expect(processIsGone(pid, "darwin-lstart-utc-v1:earlier")).toBe(true);
      expect(processStartTime(pid)).toBeUndefined();
      process.kill(pid, 0);
    } finally {
      await exit;
    }
  },
  5000,
);
