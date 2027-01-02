import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { test, expect } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  processes,
  probePid,
  packedCommand,
  isolatedHome,
} from "./home-process.ts";

test("packed observer sees literal and JSON folder arguments and probes the detached launcher", async () => {
  const folder = join(tmpdir(), "Home with spaces " + randomUUID());
  const children = [folder, JSON.stringify({ dataDir: folder })].map((arg) =>
    spawn("node", ["-e", "setInterval(()=>{},1000)", arg], {
      detached: true,
      windowsHide: true,
      stdio: "ignore",
    }),
  );
  const exits = children.map(
    (child) =>
      new Promise<void>((resolve) => child.once("exit", () => resolve())),
  );
  try {
    expect(processes(folder)).toHaveLength(2);
    expect(process.kill(probePid(children[0]!.pid!), 0)).toBe(true);
  } finally {
    for (const child of children) child.kill();
    await Promise.all(exits);
  }
  expect(processes(folder)).toHaveLength(0);
}, 15000);

test("packed observer sees spaces and non-English letters in folder arguments", async () => {
  const folder = join(tmpdir(), "Home café 日本語 Ω " + randomUUID());
  const children = [folder, JSON.stringify({ dataDir: folder })].map((arg) =>
    spawn("node", ["-e", "setInterval(()=>{},1000)", arg], {
      detached: true,
      windowsHide: true,
      stdio: "ignore",
    }),
  );
  const exits = children.map(
    (child) =>
      new Promise<void>((resolve) => child.once("exit", () => resolve())),
  );
  try {
    expect(processes(folder)).toHaveLength(2);
  } finally {
    for (const child of children) child.kill();
    await Promise.all(exits);
  }
  expect(processes(folder)).toHaveLength(0);
}, 15000);

test("packed launcher uses the installed entry and confines profile and temp files", () => {
  const root = mkdtempSync(join(tmpdir(), "forge launch "));
  try {
    const modules = join(root, "node_modules");
    const entry = join(modules, "@southbrick", "forge", "dist", "bin");
    mkdirSync(entry, { recursive: true });
    mkdirSync(join(modules, ".bin"));
    const script = join(entry, "forge.js");
    writeFileSync(
      script,
      'console.log(JSON.stringify([require("node:os").homedir(),require("node:os").tmpdir(),process.argv[2]]))',
    );
    const shim = join(modules, ".bin", "forge.cmd");
    writeFileSync(shim, "@exit /b 1");
    const [program, ...args] = packedCommand(
      process.platform === "win32" ? shim : script,
    );
    const result = spawnSync(program, [...args, root], {
      env: isolatedHome(root),
      encoding: "utf8",
      timeout: 3000,
    });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([root, root, root]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 10000);
