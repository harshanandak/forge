const { DatabaseSync } = require("node:sqlite"),
  fs = require("fs"),
  ws = require(process.env.WS);
const db = new DatabaseSync(":memory:"),
  proto = Object.getPrototypeOf(db.prepare("select 1"));
db.close();
const c = { read: 0, write: 0, ping: 0, send: 0, timers: 0, requests: 0 };
function hook(p, k, f) {
  const orig = p[k];
  p[k] = function (...args) {
    f.call(this, ...args);
    return orig.apply(this, args);
  };
}
for (const k of ["run", "iterate", "get", "all"])
  hook(proto, k, function () {
    c[/^\s*(select|pragma|with)/i.test(this.sourceSQL) ? "read" : "write"]++;
  });
for (const k of ["ping", "send"]) hook(ws.prototype, k, () => c[k]++);
hook(require("http").Server.prototype, "emit", (k) => {
  if (k === "request") c.requests++;
});
require("async_hooks")
  .createHook({
    before() {
      if (
        require("async_hooks").executionAsyncResource()?.constructor.name ===
        "Timeout"
      )
        c.timers++;
    },
  })
  .enable();
process.on("SIGUSR2", () =>
  fs.appendFileSync(
    process.env.METRICS,
    JSON.stringify({
      ...c,
      ...process.cpuUsage(),
      rss: process.memoryUsage.rss(),
      at: Date.now(),
    }) + "\n",
  ),
);
