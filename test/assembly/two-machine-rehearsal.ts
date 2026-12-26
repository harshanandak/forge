import { Database } from "bun:sqlite";
import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { networkInterfaces, userInfo } from "node:os";
import { join } from "node:path";
import { isIPv4 } from "node:net";
import { killOwned, processStartTime } from "../tools/owned-process.ts";
import { freePort } from "../serve/support.ts";
import { bin, profile, project } from "./sync-client.fixture.ts";
import { syncProxy } from "./live-sync-proxy.fixture.ts";
import { until } from "./remote-ssh-host.fixture.ts";

const [, , role, address = ""] = process.argv;
const host = role === "host";
const started = Date.now();
function report(step: string, fields: object = {}) {
  console.log(
    JSON.stringify({ role, step, elapsedMs: Date.now() - started, ...fields }),
  );
}
function check(ok: unknown, why: string): asserts ok {
  if (!ok) throw new Error(why);
}
const interfaces = networkInterfaces();
check(
  (host || role === "peer") &&
    isIPv4(address) &&
    /^(127\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(address) &&
    (!host ||
      Object.values(interfaces)
        .flat()
        .some((i) => i?.address === address)),
  "Expected host or peer and a loopback or Tailscale IPv4 address local to host",
);
const dir = mkdtempSync("/tmp/forge-pair-");
let server: ChildProcess | undefined,
  proxy: ReturnType<typeof syncProxy> | undefined,
  db: Database | undefined;
let stop = () => {},
  send: (s: string) => void = (s: string) => {
    throw new Error("control disconnected " + s.length);
  };
const messages = new Map<string, string>();
function receive(message: string) {
  const [key, value] = message.split(":");
  if (key) messages.set(key, value ?? "");
}
async function exchange(key: string, value = "", timeout = 120000) {
  send(key + ":" + value);
  await until(
    "peer " + key,
    () => {
      check(!messages.has("failed"), "other role failed");
      return messages.has(key);
    },
    timeout,
  );
  return messages.get(key)!;
}
function isolated(name: string, blocks: string[]) {
  const p = profile(dir, name, blocks, 60000);
  for (const path of [
    p.env.HOME,
    p.env.USERPROFILE,
    p.env.FORGE_HOME,
    p.env.FORGE_DEVICE_ROOT,
    p.env.XDG_CONFIG_HOME,
  ])
    check(
      path.startsWith(dir + "/") && path !== userInfo().homedir,
      "Unsafe profile",
    );
  return p;
}
function owned() {
  return readdirSync("/proc").flatMap((n) => {
    if (!/^\d+$/.test(n)) return [];
    try {
      const pid = Number(n),
        stamp = processStartTime(pid);
      return stamp && readlinkSync("/proc/" + n + "/cwd").startsWith(dir + "/")
        ? [{ pid, stamp }]
        : [];
    } catch {
      return [];
    }
  });
}
let log = "",
  phase = "setup";
const sensitive = [address, "127.0.0.1"];
function clean(value: string) {
  return sensitive
    .reduce((s, v) => s.replaceAll(v, "[redacted]"), value)
    .replace(/Bearer \S+/gi, "Bearer [redacted]");
}
async function run() {
  const c = isolated(host ? "alpha" : "bravo", ["work", "cloud", "memory"]);
  let origin = "",
    token: string,
    device = "";
  const h = isolated("server", ["serve"]);
  const data = ["--data-dir", join(dir, "data")];
  const admin = (...args: string[]) => h.call(["serve", ...args, ...data]);
  if (host) {
    const port = await freePort();
    origin = "http://" + address + ":" + port;
    const init = await admin("init");
    sensitive.push(String(init["adminToken"]));
    await admin("register", "--project", project);
    server = spawn(
      "node",
      [
        bin,
        "serve",
        "start",
        ...data,
        "--bind",
        address,
        "--port",
        String(port),
      ],
      { cwd: h.cwd, env: h.env, stdio: ["ignore", "pipe", "pipe"] },
    );
    for (const stream of [server.stdout, server.stderr])
      stream?.on("data", (chunk) => {
        log += String(chunk);
      });
    await until(
      "serve health",
      () =>
        fetch(origin + "/healthz", { signal: AbortSignal.timeout(3000) }).then(
          (r) => r.ok,
          () => false,
        ),
      30000,
    );
    const mint = (name: string) =>
      admin(
        "device",
        "mint",
        "--project",
        project,
        "--device",
        name,
        "--session",
        name,
        "--ttl-ms",
        "7200000",
      );
    const a = await mint("alpha"),
      b = await mint("bravo");
    token = String(a["token"]);
    device = String(b["id"]);
    const key = crypto.randomUUID();
    sensitive.push(key, String(b["token"]));
    let linked = false;
    const control = Bun.serve({
      hostname: address,
      port: 0,
      idleTimeout: 0,
      fetch(req, s) {
        if (
          !linked &&
          req.headers.get("authorization") === key &&
          s.upgrade(req)
        ) {
          linked = true;
          return;
        }
        return new Response(null, { status: 403 });
      },
      websocket: {
        idleTimeout: 0,
        open(ws) {
          send = (s) => {
            ws.send(s);
          };
        },
        message(_, m) {
          receive(String(m));
        },
      },
    });
    stop = () => {
      void control.stop(true);
    };
    const file = join(dir, "peer");
    writeFileSync(
      file,
      JSON.stringify({ port, control: control.port, key, token: b["token"] }),
      { mode: 0o600, flag: "wx" },
    );
    report("ready", { file });
    await until("peer connection", () => linked, 300000);
    rmSync(file);
  } else {
    const input = await Promise.race([
      Bun.stdin.text(),
      Bun.sleep(60000).then(() => {
        throw new Error("stdin timeout");
      }),
    ]);
    const cfg = JSON.parse(input) as {
      port: number;
      control: number;
      token: string;
      key: string;
    };
    token = cfg.token;
    origin = "http://" + address + ":" + cfg.port;
    const ws = new WebSocket("ws://" + address + ":" + cfg.control, {
      headers: { authorization: cfg.key },
    });
    ws.onmessage = (e) => receive(String(e.data));
    stop = () => ws.close();
    await until("control connection", () => ws.readyState === 1, 30000);
    send = (s) => {
      ws.send(s);
    };
  }
  sensitive.push(token);
  proxy = syncProxy(origin);
  await c.call(
    ["remote", "connect", proxy.origin, "--token-stdin", "--project", project],
    token,
  );
  const create = async (title: string) =>
    String((await c.issue("create", { title, kind: "task" }))["id"]);
  const mine = await create(role!);
  const other = await exchange("created", mine);
  const id = host ? mine : other;
  const target = host
    ? String(
        (await c.issue("create", { title: "contest", kind: "task" }))["id"],
      )
    : "";
  const shared = await exchange("shared", target);
  const contest = host ? target : shared;
  await c.issue("claim", { id: mine, ttlSeconds: 3600 });
  c.env.FORGE_CLOUD_REPLY_REFRESH_DISABLE = "0";
  await c.issue("show", { id: other });
  const folder = join(c.home, ".forge", "cache", "cloud");
  db = new Database(
    join(
      folder,
      readdirSync(folder).find((f) => f.endsWith(".sqlite"))!,
    ),
    { readonly: true },
  );
  const cached = (title: string, issue = other) =>
    !!db!
      .query(
        "SELECT 1 FROM replies WHERE op='issue.show' AND json_extract(result,'$.id')=? AND json_extract(result,'$.title')=?",
      )
      .get(issue, title);
  await until("refresher hello", () => proxy!.events.includes("replay"), 60000);
  const update = (title: string, expectRevision: number) =>
    c.issue("update", { id: mine, title, expectRevision });
  for (const writer of ["host", "peer"]) {
    phase = "push-" + writer;
    if (role !== writer) await c.issue("show", { id: other });
    await exchange(phase);
    const t = Date.now();
    if (role === writer) await update(phase, 1);
    else await until("passive cache " + writer, () => cached(phase), 60000);
    report(phase, { ms: Date.now() - t });
  }
  phase = "conflict";
  await exchange("claim");
  const result = await c.run(["issue", "claim", "--id", contest]);
  const outcome = result.ok ? "winner" : result.error.code;
  const rival = await exchange("outcome", outcome);
  check(
    [outcome, rival].sort().join() === "LEASE_HELD,winner",
    "claim outcomes " + outcome + " " + rival,
  );
  if (result.ok)
    await c.issue("update", { id: contest, title: role, expectRevision: 1 });
  await exchange("won");
  const won = await c.issue("show", { id: contest });
  check(
    won["revision"] === 2 &&
      won["title"] === (result.ok ? role : host ? "peer" : "host"),
    "winner mismatch",
  );
  report(phase, { outcome });
  phase = "offline";
  const offline: string[] = [];
  for (let i = 0; i < 4; i++) {
    const local = host ? await create("before" + i) : "";
    const remote = await exchange("offline" + i, local);
    offline.push(host ? local : remote);
    if (host) await c.issue("claim", { id: local });
    else await c.issue("show", { id: remote });
  }
  await exchange("warm");
  proxy.events.length = 0;
  proxy.changes.length = 0;
  if (!host) {
    proxy.cut();
    await until(
      "cut",
      () => proxy!.events.some((e) => e.startsWith("close ")),
      30000,
    );
  }
  await exchange("cut");
  if (host)
    for (const [i, item] of offline.entries())
      await c.issue("update", {
        id: item,
        title: "away" + i,
        expectRevision: 1,
      });
  await exchange("written");
  if (!host) {
    check(
      offline.every((item, i) => cached("before" + i, item)),
      "offline cache changed",
    );
    proxy.resume();
    await until("replay", () => proxy!.events.includes("replay"), 60000);
    for (const [i, item] of offline.entries()) {
      check(
        proxy.changes
          .flatMap((frame) => frame.issues)
          .filter((value) => value === item).length === 1,
        "replay count",
      );
      const current = await c.issue("show", { id: item });
      check(
        current["revision"] === 2 &&
          current["title"] === "away" + i &&
          cached("away" + i, item),
        "missed offline write",
      );
    }
  }
  await exchange("caught");
  report(phase, { issues: offline.length });
  phase = "burst";
  for (let i = 0; i < 100; i++)
    await c.issue("comment", { id, body: role + "-" + i });
  await exchange("burst", "", 1200000);
  const rows = (await c.issue("comments", { id }))["records"] as {
    value: { body: string };
  }[];
  const bodies = new Set(rows.map((r) => r.value.body));
  for (const side of ["host", "peer"])
    for (let i = 0; i < 100; i++)
      check(bodies.has(side + "-" + i), "missing comment");
  check(rows.length === 200, "comment count " + rows.length);
  const revision = (await c.issue("show", { id }))["revision"];
  check(revision === 2, "revision " + String(revision));
  report(phase, { revision, comments: rows.length });
  phase = "revoke";
  await c.issue("show", { id: other });
  await until(
    "live socket before revoke",
    () =>
      Math.max(
        proxy!.events.lastIndexOf("ok"),
        proxy!.events.lastIndexOf("replay"),
      ) > proxy!.events.findLastIndex((e) => e.startsWith("close ")),
    60000,
  );
  proxy.events.length = 0;
  await exchange("revoke");
  const t = Date.now();
  if (host) {
    await admin("device", "revoke", "--project", project, "--id", device);
    const next = await c.run([
      "issue",
      "update",
      "--input",
      JSON.stringify({ id, title: "after", expectRevision: 2 }),
    ]);
    if (!next.ok) {
      report("first-update-failed", {
        error: JSON.parse(clean(JSON.stringify(next))) as unknown,
        server: clean(log),
      });
      process.exitCode = 1;
    } else report(phase, { firstTry: true });
  } else {
    await until(
      "revoked socket",
      () => proxy!.events.some((e) => e.startsWith("close ")),
      90000,
    );
    report(phase, {
      close: proxy.events.find((e) => e.startsWith("close ")),
      ms: Date.now() - t,
      changed: proxy.events.some((e) => ["push", "replay"].includes(e)),
    });
    if (
      !proxy.events.includes("close 4401") ||
      proxy.events.some((e) => ["push", "replay"].includes(e))
    )
      process.exitCode = 1;
  }
  await exchange("done");
}
try {
  await run();
} catch (e) {
  try {
    send("failed:");
  } catch {
    process.exitCode = 1;
  }
  report("failure", {
    phase,
    error: clean(e instanceof Error ? e.message : "unknown"),
    events: proxy?.events.slice(-12),
    server: phase === "revoke" ? clean(log) : undefined,
  });
  process.exitCode = 1;
} finally {
  stop();
  db?.close();
  await proxy?.stop();
  server?.kill();
  await until(
    "owned processes exit",
    () => {
      const list = owned();
      for (const p of list) killOwned(p.pid, p.stamp);
      return !list.length;
    },
    10000,
  );
  rmSync(dir, { recursive: true, force: true });
  report("cleanup", { removed: !existsSync(dir) });
}
