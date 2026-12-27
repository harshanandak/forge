import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

let left = Number(new URL(import.meta.url).searchParams.get("before"));
const stopBefore = (owner, name) => {
  const real = owner[name];
  owner[name] = (...args) => {
    if (--left === 0) {
      if (name === "writeFileSync")
        real(args[0], args[1].slice(0, args[1].length / 2));
      process.kill(process.pid, "SIGKILL");
    }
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
