import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const coded = !import.meta.url.endsWith("?uncoded");
const link = fs.linkSync;
fs.linkSync = (from, to) => {
  if (String(to).includes(".before-"))
    throw Object.assign(
      new Error(
        `${coded ? "ENOSPC: " : ""}no space left on device, link '${from}' -> '${to}'`,
      ),
      {
        path: String(from),
        dest: String(to),
        ...(coded && { code: "ENOSPC" }),
      },
    );
  link(from, to);
};
syncBuiltinESMExports();
