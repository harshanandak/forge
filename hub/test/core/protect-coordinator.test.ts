/// <reference types="bun" />

import { afterAll, afterEach, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { fileText, protectionFixture, timeout } from "./protect-fixture.ts";
import { fail, ok, recorder, refused } from "./protect-runner.fixture.ts";

const { temp, cleanup } = protectionFixture();
const rows = [
  31,
  32,
  33,
  34,
  36,
  ...Array.from({ length: 16 }, (_, i) => i + 59),
];
const covered = new Set<number>();
const cover = (list: string) => {
  for (const row of list.split(" ")) covered.add(Number(row));
};

afterEach(cleanup);
afterAll(() => {
  const missing = rows.filter((row) => !covered.has(row));
  console.log(
    `COVERED ${covered.size} OF ${rows.length}: rows 31-34, 36 and 59-74; missing: ${missing.join(",") || "none"}`,
  );
});

type Twist = (stat: BigIntStats, call: number) => void;
const at = (call: number, change: (stat: BigIntStats) => void) =>
  ((stat, seen) => {
    if (seen === call) change(stat);
  }) satisfies Twist;

test.each<[string, string, "dir" | "file", "dir" | "file", Twist, number]>([
  ["31", "initial lstat fails", "dir", "dir", at(0, fail), 0],
  [
    "32",
    "symbolic link",
    "dir",
    "dir",
    at(0, (s) => Object.assign(s, { isSymbolicLink: () => true })),
    0,
  ],
  ["33", "directory read as a file", "dir", "file", () => undefined, 0],
  ["33", "file read as a directory", "file", "dir", () => undefined, 0],
  ["34", "second link", "file", "file", at(0, (s) => (s.nlink = 2n)), 0],
  ["36", "replaced after the check", "dir", "dir", at(1, (s) => s.ino++), 1],
  ["36", "zero inode", "dir", "dir", (s) => (s.ino = 0n), 1],
  ["36", "owner changed", "dir", "dir", at(1, (s) => s.uid++), 1],
  ["36", "mode changed", "file", "file", at(1, (s) => (s.mode ^= 0o100n)), 1],
  ["36", "final lstat fails", "dir", "dir", at(1, fail), 1],
])(
  "Windows protectPath row %s refuses: %s",
  (list, _name, actual, kind, twist, launched) => {
    const path = join(temp(), "target");
    if (actual === "dir") mkdirSync(path);
    else writeFileSync(path, fileText);
    let call = 0;
    const { launches, guard } = recorder(() => ok("private"));
    const protector = guard({
      lstat(target) {
        const stat = lstatSync(target, { bigint: true });
        twist(stat, call++);
        return stat;
      },
    });
    expect([protector.protectPath(path, kind), launches.length]).toEqual([
      false,
      launched,
    ]);
    cover(list);
  },
  timeout,
);

type Case = {
  verify?: boolean;
  harden?: boolean;
  existing?: boolean;
  replace?: boolean;
  parent?: () => void;
  stat?: (stat: BigIntStats, file: FileHandle) => void;
  target?: (stat: BigIntStats, hardened: boolean) => void;
};

const verify = ["verify"];
const harden = ["verify", "harden-file"];
const afterHarden =
  (change: (stat: BigIntStats) => void) =>
  (stat: BigIntStats, hardened: boolean) => {
    if (hardened) change(stat);
  };

function rejectClose(file: FileHandle) {
  const close = file.close.bind(file);
  file.close = async () => {
    await close();
    throw new Error("injected close");
  };
}

test.each<[string, string, Case, string[], boolean, boolean]>([
  ["59", "parent refused", { verify: false }, verify, false, false],
  ["59", "parent stat throws", { parent: fail }, [], false, false],
  ["60", "target exists", { existing: true }, verify, false, true],
  ["61 73", "handle stat throws", { stat: fail }, verify, false, true],
  ["62 74", "path stat throws", { target: fail }, verify, false, true],
  [
    "63 71",
    "second link",
    { target: (s) => (s.nlink = 2n) },
    verify,
    false,
    false,
  ],
  ["64 72", "replaced path", { target: (s) => s.ino++ }, verify, false, true],
  ["64 72", "other device", { target: (s) => s.dev++ }, verify, false, true],
  ["64 72", "file replaced on disk", { replace: false }, verify, false, true],
  ["64 73", "zero inode", { stat: (s) => (s.ino = 0n) }, verify, false, true],
  ["65 71", "harden refused", { harden: false }, harden, false, false],
  [
    "66 72",
    "replaced after harden",
    { target: afterHarden((s) => s.ino++) },
    harden,
    false,
    true,
  ],
  [
    "66 72",
    "other device after harden",
    { target: afterHarden((s) => s.dev++) },
    harden,
    false,
    true,
  ],
  [
    "66 72",
    "file replaced on disk after harden",
    { replace: true },
    harden,
    false,
    true,
  ],
  [
    "67 74",
    "final stat throws",
    { target: afterHarden(fail) },
    harden,
    false,
    true,
  ],
  ["68", "accepted", {}, harden, true, true],
  [
    "69",
    "link added after harden",
    { target: afterHarden((s) => (s.nlink = 2n)) },
    harden,
    true,
    true,
  ],
  [
    "70",
    "close rejects",
    { harden: false, stat: (_s, file) => rejectClose(file) },
    harden,
    false,
    false,
  ],
])(
  "Windows createPrivateFile coordinator rows %s: %s",
  async (list, _name, options, operations, accepted, kept) => {
    const parent = temp();
    const target = join(parent, "private-file");
    if (options.existing) writeFileSync(target, fileText);
    let hardened = false;
    let replaced: BigIntStats | undefined;
    const { launches, guard } = recorder(({ operation }) => {
      hardened ||= operation === "harden-file";
      const allowed = operation === "verify" ? options.verify : options.harden;
      return (allowed ?? true) ? ok("private") : refused;
    });
    const file = await guard({
      lstat(path) {
        if (path === target && options.replace === hardened && !replaced) {
          renameSync(target, `${target}.moved`);
          writeFileSync(target, "replacement");
          replaced = lstatSync(target, { bigint: true });
        }
        const stat = lstatSync(path, { bigint: true });
        if (path === parent) options.parent?.();
        if (path === target) options.target?.(stat, hardened);
        return stat;
      },
      async statFile(handle) {
        const stat = await handle.stat({ bigint: true });
        options.stat?.(stat, handle);
        return stat;
      },
    }).createPrivateFile(target);
    expect([
      file !== null,
      launches.map(({ operation, path, kind }) => [operation, path, kind]),
      existsSync(target),
    ]).toEqual([
      accepted,
      operations.map((operation) =>
        operation === "verify"
          ? [operation, parent, "dir"]
          : [operation, target, "file"],
      ),
      kept,
    ]);
    if (options.existing) expect(readFileSync(target, "utf8")).toBe(fileText);
    if (replaced) {
      const { dev, ino } = lstatSync(target, { bigint: true });
      expect([readFileSync(target, "utf8"), dev, ino]).toEqual([
        "replacement",
        replaced.dev,
        replaced.ino,
      ]);
    }
    cover(list);
    if (file === null) return;
    try {
      await file.writeFile(fileText);
      expect(readFileSync(target, "utf8")).toBe(fileText);
      const { ino } = await file.stat({ bigint: true });
      expect(ino).toBe(lstatSync(target, { bigint: true }).ino);
    } finally {
      await file.close();
    }
  },
  timeout,
);
