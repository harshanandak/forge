import { deepEqual, equal, ok } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, globSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { reference } from "./core/protect-windows-reference.ts";
import { binaryName } from "./koffi-load.fixture.ts";
import { hubTestTemp } from "./temp.ts";

type Launch = {
  method: string;
  file: string;
  args: string[];
  operation: string | null;
};
type Report = { execPath: string; results: boolean[]; launches: Launch[][] };
type Row = [result: boolean, operations: string[]];

const temp = process.env.RUNNER_TEMP;
ok(temp);
equal(process.platform, "win32");
const proof = join(temp, "hub-acl-proof");
const offline = join(proof, "offline");
const worker = fileURLToPath(
  new URL("./installed-protect-worker.fixture.mjs", import.meta.url),
);
const env: NodeJS.ProcessEnv = { ...process.env };
for (const key of ["NODE_PATH", "NODE_OPTIONS", "BUN_OPTIONS"]) delete env[key];
const runtimes = Object.entries({ node: process.execPath, bun: "bun.exe" });
const installed = (consumer: string, path: string) =>
  join(consumer, "node_modules/forge-hub", path);
const healthy: Row[] = [
  [true, ["create-dir"]],
  [true, ["verify"]],
  [true, ["verify-chain"]],
  [true, ["verify", "harden-file"]],
  [true, ["verify"]],
  [true, ["create-file"]],
];
const missing: Row[] = [
  [false, ["verify"]],
  [false, ["create-dir"]],
];
const failures: Error[] = [];
const seeds = new Map<string, string>();
const cleanup: string[] = [];

function row(label: string, body: () => void) {
  try {
    body();
    console.log(`${label}: passed`);
  } catch (error) {
    console.error(`${label}: FAILED`, error);
    failures.push(new Error(label, { cause: error }));
  }
}

function launch(
  runtime: string,
  consumer: string,
  mode: string,
  base: string,
  rows: Row[],
) {
  const protect = pathToFileURL(installed(consumer, "dist/core/protect.js"));
  const started = Date.now();
  const child = spawnSync(runtime, [worker, mode, protect.href, base], {
    cwd: consumer,
    env,
    encoding: "utf8",
    timeout: 60_000,
  });
  deepEqual([child.status, child.stderr, child.error], [0, "", undefined]);
  const report = JSON.parse(child.stdout) as Report;
  const launches = report.launches.map((calls) =>
    calls.map(({ args, ...rest }) => ({
      ...rest,
      args: args.map((arg) => resolve(arg).toLowerCase()),
    })),
  );
  console.log(
    `${mode} ${report.execPath} in ${consumer}: ${Date.now() - started} ms\n${JSON.stringify(launches)}`,
  );
  equal(
    basename(report.execPath, ".exe").toLowerCase(),
    basename(runtime, ".exe").toLowerCase(),
  );
  const helper = installed(consumer, "bin/windows-security-helper.mjs");
  deepEqual(
    [report.results, launches],
    [
      rows.map(([result]) => result),
      [
        [],
        ...rows.map(([, operations]) =>
          operations.map((operation) => ({
            method: "spawnSync",
            file: report.execPath,
            args: [helper.toLowerCase()],
            operation,
          })),
        ),
      ],
    ],
  );
}

for (const [name, runtime] of runtimes)
  for (const consumer of [offline, join(proof, "normal")]) {
    const base = hubTestTemp("forge-hub-installed-");
    cleanup.push(base);
    if (consumer === offline) seeds.set(name, base);
    row(`healthy ${name} ${basename(consumer)}`, () => {
      launch(runtime, consumer, "healthy", base, healthy);
      const dir = join(base, "private-dir");
      deepEqual(
        reference([
          { path: dir, kind: "dir", chain: false },
          { path: dir, kind: "dir", chain: true },
          { path: join(dir, "private-file"), kind: "file", chain: false },
          { path: join(dir, "windows-file"), kind: "file", chain: false },
        ]),
        Array.from({ length: 4 }, () => ({ ok: true, diagnostic: "" })),
      );
    });
  }

const removals: Record<string, (copy: string) => string> = {
  "missing-native": (copy) => {
    const [binary, ...extra] = globSync(`**/${binaryName}`, { cwd: copy });
    ok(binary && !extra.length);
    return join(copy, binary);
  },
  "missing-helper": (copy) =>
    installed(copy, "bin/windows-security-helper.mjs"),
};
for (const [mode, removal] of Object.entries(removals)) {
  const copy = join(proof, `installed-${mode}`);
  cleanup.push(copy);
  rmSync(copy, { recursive: true, force: true });
  cpSync(offline, copy, { recursive: true });
  const removed = removal(copy);
  ok(existsSync(removed));
  rmSync(removed);
  ok(!existsSync(removed));
  console.log(`${mode}: removed ${removed}`);
  for (const [name, runtime] of runtimes)
    row(`${mode} ${name}`, () => {
      const base = seeds.get(name);
      ok(base && existsSync(join(base, "private-dir")));
      launch(runtime, copy, mode, base, missing);
      ok(!existsSync(join(base, `${mode}-dir`)));
    });
}

for (const path of cleanup) rmSync(path, { recursive: true, force: true });
if (failures.length)
  throw new AggregateError(failures, "Installed hub protection malfunction");
