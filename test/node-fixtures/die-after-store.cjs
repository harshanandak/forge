const fs = require("node:fs");
const { syncBuiltinESMExports } = require("node:module");

const unlink = fs.unlinkSync;
fs.unlinkSync = (path) => {
  unlink(path);
  if (!String(path).includes(".stage-")) return;
  fs.writeSync(1, "killed");
  process.kill(process.pid, "SIGKILL");
};
syncBuiltinESMExports();
