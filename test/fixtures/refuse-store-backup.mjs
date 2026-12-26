import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const link = fs.linkSync;
fs.linkSync = (from, to) => {
  if (String(to).includes(".before-"))
    throw Object.assign(new Error("ENOSPC: no space left on device"), {
      code: "ENOSPC",
    });
  link(from, to);
};
syncBuiltinESMExports();
