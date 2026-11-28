import { mkdirSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { basename, join } from "node:path";
import { text } from "node:stream/consumers";

const { path } = JSON.parse(
  Buffer.from(await text(process.stdin), "base64").toString("utf8"),
);
const pause = (ms) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const modes = {
  "exit-1": () => {
    process.stdout.write("private");
    process.exitCode = 1;
  },
  stderr: () => {
    process.stdout.write("private");
    process.stderr.write("warning");
  },
  extra: () => process.stdout.write("private\nextra"),
  flood: () => process.stdout.write("private".padEnd(40_000)),
  padded: () => process.stdout.write(" \r\nprivate\r\n"),
  unverified: () => process.stdout.write("published_unverified"),
  "stall-before": () => {
    pause(7_000);
    mkdirSync(path);
  },
  "stall-after": () => {
    mkdirSync(`${path}.stage`);
    renameSync(`${path}.stage`, path);
    writeSync(1, "published_unverified");
    pause(7_000);
    writeFileSync(join(path, "late"), "");
  },
};
modes[basename(path)]();
