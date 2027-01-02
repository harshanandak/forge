const fs = require("node:fs");
const cp = require("node:child_process");
const http = require("node:http");
const t0 = performance.now();
const out = fs.openSync(process.env.FORGE_TRACE_FILE, "a");
const write = fs.writeSync;
const say = (text) => {
  try {
    write(
      out,
      `${process.pid} ${Math.round(performance.now() - t0)} ${text}\n`,
    );
  } catch {}
};
say(`start uptime=${Math.round(process.uptime() * 1000)}`);
const count = {};
function wrap(owner, name, limit, label) {
  const old = owner[name];
  owner[name] = Object.assign(function (...args) {
    const began = performance.now();
    if (limit === 0) say(`> ${name} ${label(args)}`);
    try {
      return old.apply(this, args);
    } finally {
      const ms = performance.now() - began;
      const c = (count[name] ??= [0, 0]);
      c[0]++;
      c[1] += ms;
      if (ms >= limit) say(`< ${name} ${ms.toFixed(1)}ms ${label(args)}`);
    }
  }, old);
}
const command = (a) =>
  `${a[0]} ${Array.isArray(a[1]) ? a[1].slice(0, 4).join(" ").slice(0, 120) : ""}`;
for (const name of ["spawnSync", "execFileSync", "spawn", "execFile"])
  wrap(cp, name, 0, command);
const path = (a) => String(a[0]).slice(-60);
for (const name of [
  "fsyncSync",
  "renameSync",
  "linkSync",
  "openSync",
  "mkdirSync",
  "rmSync",
  "unlinkSync",
  "realpathSync",
  "readFileSync",
  "writeFileSync",
])
  wrap(fs, name, 20, path);
const emit = http.ClientRequest.prototype.emit;
http.ClientRequest.prototype.emit = function (event, ...args) {
  if (["socket", "finish", "response", "close", "error"].includes(event))
    say(
      `http ${this.method} ${this.path} ${event} ${args[0]?.statusCode ?? args[0]?.code ?? ""}`,
    );
  return emit.call(this, event, ...args);
};
try {
  const { DatabaseSync } = require("node:sqlite");
  for (const name of ["exec", "prepare", "close"])
    wrap(DatabaseSync.prototype, name, 20, (a) =>
      String(a[0] ?? "").slice(0, 60),
    );
} catch {}
require("node:module").syncBuiltinESMExports();
setInterval(
  () => say(`tick ${process.getActiveResourcesInfo().join(",")}`),
  250,
).unref();
const stdoutWrite = process.stdout.write;
process.stdout.write = function (...a) {
  say("stdout");
  return stdoutWrite.apply(this, a);
};
process.on("exit", (code) => say(`exit ${code} ${JSON.stringify(count)}`));
