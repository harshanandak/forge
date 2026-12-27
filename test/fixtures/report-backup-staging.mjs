import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";

const mkdir = fs.mkdirSync;
fs.mkdirSync = (path, options) => {
  if (String(path).includes(".upgrade-")) {
    const ignore = join(dirname(String(path)), ".gitignore");
    const rule = fs.existsSync(ignore) ? fs.readFileSync(ignore, "utf8") : "";
    process.stderr.write(`staging after ${JSON.stringify(rule)}\n`);
  }
  return mkdir(path, options);
};
syncBuiltinESMExports();
