import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

let left = Number(new URL(import.meta.url).searchParams.get("before"));
const stopBefore = (owner, name) => {
  const real = owner[name];
  owner[name] = (...args) => {
    if (--left === 0) process.kill(process.pid, "SIGKILL");
    return real(...args);
  };
};
for (const name of [
  "copyFileSync",
  "mkdirSync",
  "renameSync",
  "rmSync",
  "symlinkSync",
  "writeFileSync",
])
  stopBefore(fs, name);
stopBefore(childProcess, "spawnSync");
syncBuiltinESMExports();
