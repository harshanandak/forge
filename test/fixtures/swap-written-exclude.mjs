import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";

const remove = fs.rmdirSync;
fs.rmdirSync = (path, ...rest) => {
  remove(path, ...rest);
  if (!basename(String(path)).startsWith(".forge-restore-")) return;
  const info = dirname(String(path));
  if (basename(info) !== "info") return;
  fs.renameSync(join(info, "exclude"), join(info, "written"));
  fs.symlinkSync(join(info, "unrelated"), join(info, "exclude"));
};
syncBuiltinESMExports();
