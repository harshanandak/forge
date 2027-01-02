import {
  request,
  valueOf,
} from "../../src/assembly/remote-migrate-protocol.ts";
import { createHash } from "node:crypto";
import {
  deviceRootOverride,
  privateLocation,
  privateRoot,
} from "../../src/adapters/fs/private-location.ts";
import {
  replyCachePath,
  replyCacheRefresherLockPath,
  replyCacheOriginRefresherLockPath,
} from "../../src/adapters/store-sqlite/reply-cache.ts";
import { cloudReplyRefresherEnvironment } from "../../src/assembly/cloud-refresher-launch.ts";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Registry } from "../../src/serve/registry.ts";
import { freePort, makeDatabase } from "../serve/support.ts";
import { commandReply, scrubOutput } from "./command-reply.fixture.ts";
import { spawnCapture } from "../spawn-capture.ts";
import { killOwned, processStartTime } from "../tools/owned-process.ts";
import {
  credentialStore,
  openCloudFiles,
} from "../../src/assembly/cloud-profile.ts";
import { daemonDeviceRoot } from "../../src/assembly/daemon-protocol.ts";
import { tunnelEnvironment } from "../../src/assembly/remote-connect.ts";
import { entry, OTHER_PROJECT_ID, PROJECT_ID } from "./cloud-fixture.ts";
import { until } from "./remote-ssh-host.fixture.ts";

const bin = resolve(import.meta.dirname, "../../dist/bin/forge.js");
const project = "loopback";

async function settleClients<T extends readonly unknown[]>(
  tasks: readonly [...T],
) {
  try {
    return await Promise.all(tasks);
  } catch (first) {
    await Promise.allSettled(tasks);
    throw first;
  }
}

test("client failure waits for the sibling and preserves the first error", async () => {
  const sibling = Promise.withResolvers<void>();
  const first = new Error("first client failed");
  const events: string[] = [];
  const result = settleClients([
    sibling.promise.finally(() => events.push("sibling")),
    Promise.reject(first),
  ]).catch((error: unknown) => {
    events.push("teardown");
    return error;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  sibling.reject(new Error("second client failed"));
  expect(await result).toBe(first);
  expect(events).toEqual(["sibling", "teardown"]);
}, 1000);

function cliSession(cwd: string, env: NodeJS.ProcessEnv) {
  const child = spawn(
    "node",
    [resolve(import.meta.dirname, "sync-cli.fixture.ts")],
    {
      cwd,
      env,
      stdio: "pipe",
      windowsHide: true,
    },
  );
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  return {
    async run(args: string[]) {
      const timer = setTimeout(() => child.kill(), 10_000);
      try {
        stderr = "";
        child.stdin.write(JSON.stringify(args) + "\n");
        let stdout = "";
        for (;;) {
          const line = await lines.next();
          if (line.done) throw new Error("CLI exited: " + stderr);
          if (line.value.startsWith("exit ")) {
            return commandReply(args, {
              stdout,
              stderr,
              status: Number(line.value.slice(5)),
              signal: null,
              error: null,
            });
          }
          stdout += line.value + "\n";
        }
      } finally {
        clearTimeout(timer);
      }
    },
    async close() {
      child.kill();
      await closed;
    },
  };
}
function profile(
  dir: string,
  name: string,
  blocks: string[],
  track?: {
    start(label: string): () => void;
    finish(label: string, failed?: boolean): void;
  },
) {
  const cwd = join(dir, name);
  const home = join(dir, name + "-home");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(join(cwd, ".forge"), { recursive: true });
  writeFileSync(
    join(cwd, ".forge", "config.yaml"),
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: Object.fromEntries(
        blocks.map((b) => [b, { source: { builtin: "forge/" + b } }]),
      ),
    }),
  );
  writeFileSync(
    join(cwd, ".forge", "project.json"),
    JSON.stringify({ schema: 1, id: PROJECT_ID }),
  );
  const env = {
    PATH: process.env.PATH,
    NODE_COMPILE_CACHE: join(dir, "compile-cache"),
    SystemRoot: process.env.SystemRoot,
    HOME: home,
    USERPROFILE: home,
    FORGE_HOME: name === "alpha" ? undefined : join(dir, name + "-forge"),
    FORGE_DEVICE_ROOT: join(dir, name + "-device"),
    FORGE_DEVICE_ID: name,
    FORGE_SESSION: name,
    FORGE_DAEMON: "0",
    FORGE_CLOUD_REPLY_REFRESH_DISABLE: "1",
  };
  let session: ReturnType<typeof cliSession> | undefined;
  async function run(args: string[], input?: string) {
    const label = `${name}:${args.slice(0, 2).join(" ")}`;
    const stop = track?.start(label);
    const started = Date.now();
    try {
      if (
        session &&
        args[0] !== "remote" &&
        env.FORGE_CLOUD_REPLY_REFRESH_DISABLE === "1"
      ) {
        const reply = await session.run(args);
        stop?.();
        return reply;
      }
      const out = await spawnCapture("node", [bin, ...args], {
        cwd,
        env,
        timeout: 10_000,
        ...(input === undefined ? {} : { input }),
      });
      const reply = commandReply(args, out, Date.now() - started);
      stop?.();
      return reply;
    } catch (error) {
      track?.finish(label, true);
      throw error;
    }
  }
  async function call(args: string[], input?: string) {
    const reply = await run(args, input);
    if (!reply.ok)
      throw new Error(
        args.slice(0, 2).join(" ") + " failed: " + reply.error.code,
      );
    return reply.result as Record<string, unknown>;
  }
  return {
    cwd,
    env,
    home,
    run,
    call,
    open: () => (session ??= cliSession(cwd, env)),
    close: () => session?.close(),
    issue: (verb: string, input: object = {}) =>
      call(["issue", verb, "--input", JSON.stringify(input)]),
  };
}

function refresher(cwd: string) {
  for (const entry of readdirSync("/proc").filter((n) => /^\d+$/.test(n))) {
    try {
      const pid = Number(entry);
      const started = processStartTime(pid);
      if (
        started &&
        readFileSync("/proc/" + entry + "/cmdline", "utf8").includes(
          "cloud-reply-refresher.js",
        ) &&
        readlinkSync("/proc/" + entry + "/cwd") === cwd
      )
        return { pid, started };
    } catch {
      continue;
    }
  }
  return undefined;
}

function connected(pid: number, port: number) {
  const target = "0100007F:" + port.toString(16).toUpperCase().padStart(4, "0");
  const sockets = readFileSync("/proc/net/tcp", "utf8")
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((row) => row[2] === target && row[3] === "01")
    .map((row) => "socket:[" + row[9] + "]");
  const fd = "/proc/" + pid + "/fd";
  return readdirSync(fd).some((file) => {
    try {
      return sockets.includes(readlinkSync(join(fd, file)));
    } catch {
      return false;
    }
  });
}

async function observeRefresh(
  a: ReturnType<typeof profile>,
  b: ReturnType<typeof profile>,
  port: number,
  id: string,
) {
  b.env.FORGE_CLOUD_REPLY_REFRESH_DISABLE = "0";
  try {
    await a.issue("claim", { id });
    await b.issue("show", { id });
    await until(
      "B refresher connection",
      () => {
        const child = refresher(b.cwd);
        return !!child && connected(child.pid, port);
      },
      4500,
    );
    const child = refresher(b.cwd);
    if (!child) throw new Error("B refresher exited");
    const folder = join(b.env.FORGE_DEVICE_ROOT, "cache", "cloud");
    const files = readdirSync(folder).filter((file) =>
      file.endsWith(".sqlite"),
    );
    expect(files).toHaveLength(1);
    const db = new Database(join(folder, files[0]!), { readonly: true });
    try {
      const title = "Live sapphire";
      const start = performance.now();
      await a.issue("update", { id, title, expectRevision: 1 });
      await until(
        "B local cache to reflect A",
        () =>
          !!db
            .query(
              "SELECT 1 FROM replies WHERE op = 'issue.show' AND json_extract(result, '$.title') = ?",
            )
            .get(title),
        3500,
      );
      expect(connected(child.pid, port)).toBe(true);
      console.log(
        "B refresher pid",
        child.pid,
        "write start to cache ms",
        Math.round(performance.now() - start),
      );
    } finally {
      db.close();
    }
  } finally {
    const child = refresher(b.cwd);
    if (child) {
      killOwned(child.pid, child.started);
      await until("B refresher exit", () => !refresher(b.cwd), 2500);
    }
  }
}

async function observeDelivery(
  a: ReturnType<typeof profile>,
  b: ReturnType<typeof profile>,
  origin: string,
  id: string,
  revoke: () => Promise<unknown>,
) {
  await a.issue("claim", { id });
  await b.issue("show", { id });
  const env = cloudReplyRefresherEnvironment(
    {
      origin,
      home: b.home,
      device: b.env.FORGE_DEVICE_ID,
      projects: [{ identity: PROJECT_ID, project }],
    },
    b.env,
  );
  const child = spawn(
    "node",
    [resolve(import.meta.dirname, "sync-observer.fixture.ts")],
    { cwd: b.cwd, env, stdio: "pipe" },
  );
  const closed = once(child, "close");
  const events: string[] = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    events.push(line);
  });
  try {
    await until(
      "initial hello",
      () => events.some((line) => line.includes(" hello ")),
      4500,
    );
    const folder = join(b.env.FORGE_DEVICE_ROOT, "cache", "cloud");
    const files = readdirSync(folder).filter((file) =>
      file.endsWith(".sqlite"),
    );
    expect(files).toHaveLength(1);
    const db = new Database(join(folder, files[0]!), { readonly: true });
    try {
      const cached = (title: string) =>
        !!db
          .query(
            "SELECT 1 FROM replies WHERE op = 'issue.show' AND json_extract(result, '$.title') = ?",
          )
          .get(title);
      const update = (title: string, expectRevision: number) =>
        a.issue("update", { id, title, expectRevision });
      events.length = 0;
      await update("Live sapphire", 1);
      await until("pushed cache", () => cached("Live sapphire"), 3500);
      const push = events.findIndex((line) => line.startsWith("changed push "));
      expect(push).toBeGreaterThanOrEqual(0);
      expect(events[push]).toMatch(/^changed push /);
      expect(events[push]?.split(" ")[3]).toBe(id);
      expect(events[push + 1]).toBe("fetch");
      child.stdin.write("drop\n");
      await until(
        "socket closed",
        () => events.some((line) => line.startsWith("close ")),
        2500,
      );
      await update("Away sapphire", 2);
      expect(cached("Live sapphire")).toBe(true);
      child.stdin.write("resume\n");
      await until("reconnected cache", () => cached("Away sapphire"), 4500);
      const head = Number(events[push]?.split(" ")[2]);
      const hello = "changed hello " + (head + 1) + " " + id;
      expect(events.filter((line) => line.startsWith("changed "))).toEqual([
        "changed push " + head + " " + id,
        hello,
      ]);
      await until(
        "reconnect fetch",
        () => events[events.indexOf(hello) + 1] === "fetch",
        4500,
      );
      const count = events.length;
      await revoke();
      await update("Revoked sapphire", 3);
      await until(
        "revocation close",
        () => events.includes("close 4401"),
        4500,
      );
      const refused = events.slice(count);
      expect(refused[0]).toBe("close 4401");
      expect(refused.join("\n")).not.toMatch(/^changed /m);
      await until(
        "revoked copy removed",
        () => !cached("Away sapphire") && !cached("Revoked sapphire"),
        3000,
      );
    } finally {
      db.close();
    }
  } finally {
    child.kill();
    await closed;
  }
}

test("two isolated CLI clients share issues and project memory through a restarted loopback serve", async () => {
  const dir = mkdtempSync(join(homedir(), "forge-sync-"));
  let host: ChildProcess | undefined;
  let hostOutput = "";
  let failed = false;
  const active = new Map<string, number>();
  const trace: string[] = [];
  const track = {
    start(label: string) {
      const started = Date.now();
      active.set(label, started);
      return () => {
        active.delete(label);
        trace.push(`${label}:${Date.now() - started}ms`);
      };
    },
    finish(label: string, isFailure = false) {
      const started = active.get(label);
      active.delete(label);
      if (started !== undefined)
        trace.push(
          `${label}:${Date.now() - started}ms${isFailure ? ":err" : ""}`,
        );
    },
  };
  const clients: ReturnType<typeof profile>[] = [];
  async function stop() {
    if (!host || host.exitCode !== null || host.signalCode !== null) return;
    const exited = once(host, "close");
    host.kill("SIGKILL");
    await exited;
  }
  try {
    const h = profile(dir, "host", ["serve"], track);
    const [a, b] = [
      profile(dir, "alpha", ["work", "cloud", "memory"], track),
      profile(dir, "bravo", ["work", "cloud", "memory"], track),
    ] as const;
    clients.push(a, b);
    const port = await freePort();
    const origin = "http://127.0.0.1:" + port;
    const fake = entry(Date.now(), {
      origin,
      project,
      device: "alpha",
      localDevice: "alpha",
    });
    const decoy = join(a.home, ".forge");
    await credentialStore(openCloudFiles(a.home)).save(fake);
    const cache = join(decoy, "cache", "cloud");
    mkdirSync(cache, { recursive: true });
    for (const file of [
      replyCachePath(a.home, fake),
      replyCacheRefresherLockPath(a.home, fake),
      replyCacheOriginRefresherLockPath(a.home, origin),
    ])
      writeFileSync(file, "untouched");
    const snapshot = () =>
      readdirSync(a.home, { recursive: true, withFileTypes: true })
        .map((file) => {
          const path = join(file.parentPath, file.name);
          return [
            path,
            file.isDirectory()
              ? null
              : createHash("sha256").update(readFileSync(path)).digest("hex"),
          ];
        })
        .sort();
    const before = snapshot();
    const observer = join(dir, "observe.cjs");
    const leak = join(dir, "leak");
    writeFileSync(
      observer,
      `
      const { Server } = require("node:http");
      const emit = Server.prototype.emit;
      Server.prototype.emit = function(event, ...args) {
        if (["request", "upgrade"].includes(event) && args[0].headers.authorization === "Bearer " + ${JSON.stringify(fake.token)})
          require("node:fs").writeFileSync(${JSON.stringify(leak)}, "sent");
        return emit.call(this, event, ...args);
      };
    `,
    );
    const dataDir = join(dir, "data");
    mkdirSync(dataDir, { mode: 0o700 });
    const db = makeDatabase(join(dataDir, "serve-meta.sqlite"));
    let adminToken: string;
    try {
      const registry = new Registry(db);
      adminToken = registry.init();
      registry.register(
        project,
        join(dataDir, project + ".sqlite"),
        Date.now(),
      );
    } finally {
      db.close();
    }
    async function start() {
      const stopStart = track.start("host:serve start");
      hostOutput = "";
      host = spawn(
        "node",
        [
          "--require",
          observer,
          bin,
          "serve",
          "start",
          "--data-dir",
          dataDir,
          "--port",
          String(port),
        ],
        {
          cwd: h.cwd,
          env: h.env,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        },
      );
      const capture = (chunk: Buffer) => {
        hostOutput = (hostOutput + String(chunk)).slice(-4000);
      };
      host.stdout?.on("data", capture);
      host.stderr?.on("data", capture);
      try {
        await until(
          "serve health",
          () =>
            fetch(origin + "/healthz", {
              signal: AbortSignal.timeout(500),
            }).then(
              (r) => r.ok,
              () => false,
            ),
          4500,
        );
        stopStart();
      } catch (error) {
        track.finish("host:serve start", true);
        throw new Error(
          `${String(error)} (exit ${host.exitCode}, signal ${host.signalCode})\n${scrubOutput(hostOutput, dir)}`,
          { cause: error },
        );
      }
    }
    await start();
    let tokenId = "";
    const post = async (route: string, body: object) =>
      valueOf(
        await request(
          { origin, project, adminToken },
          fetch,
          AbortSignal.timeout(10_000),
          route,
          "POST",
          JSON.stringify(body),
        ),
      );
    async function connect(c: typeof a) {
      const minted = await post("devices", {
        device: c.env.FORGE_DEVICE_ID,
        session: c.env.FORGE_SESSION,
        ttlMs: 7200000,
      });
      if (typeof minted["token"] !== "string")
        throw new Error("Missing device credential");
      if (c === b) tokenId = String(minted["id"]);
      await c.call(
        ["remote", "connect", origin, "--token-stdin", "--project", project],
        minted["token"],
      );
    }
    await settleClients([connect(a), connect(b)]);
    expect(snapshot()).toEqual(before);
    const connectedRoot = a.env.FORGE_DEVICE_ROOT;
    a.env.FORGE_DEVICE_ROOT = join(dir, "empty-device");
    const refused = await a.run(["issue", "list"]);
    expect(refused.ok ? "" : refused.error.message).toContain(
      "FORGE_DEVICE_ROOT",
    );
    expect(readdirSync(join(a.cwd, ".forge"))).not.toContain("state.sqlite");
    a.env.FORGE_DEVICE_ROOT = connectedRoot;
    a.open();
    b.open();
    const [amber, indigo] = await settleClients([
      a.issue("create", { title: "Amber", kind: "task" }),
      b.issue("create", { title: "Indigo", kind: "task" }),
    ]);
    const id = String(amber["id"]);
    const other = String(indigo["id"]);
    async function received(reader: typeof a, id: string, title: string) {
      expect((await reader.issue("list"))["items"]).toContainEqual(
        expect.objectContaining({ id, title }),
      );
      expect(await reader.issue("show", { id })).toMatchObject({ id, title });
    }
    await settleClients([
      received(b, id, "Amber"),
      received(a, other, "Indigo"),
    ]);
    const body = "Shared observation";
    await b.issue("comment", { id, body });
    const comments = async () =>
      expect((await a.issue("comments", { id }))["records"]).toMatchObject([
        { value: { body } },
      ]);
    await comments();
    const claim = ["issue", "claim", "--id", id];
    const replies = await settleClients([a.run(claim), b.run(claim)]);
    expect(replies.map((r) => (r.ok ? "winner" : r.error.code)).sort()).toEqual(
      ["LEASE_HELD", "winner"],
    );
    await b.issue("claim", { id: other });
    const update = { id: other, expectRevision: 1, title: "Violet" };
    await b.issue("update", update);
    const stale = await b.run([
      "issue",
      "update",
      "--input",
      JSON.stringify({ ...update, title: "Stale" }),
    ]);
    expect(stale.ok ? "accepted" : stale.error.code).toBe("REVISION_CONFLICT");
    expect(await b.issue("show", { id: other })).toMatchObject({
      title: "Violet",
      revision: 2,
    });
    const search = async (c: typeof a, level: string, query: string) =>
      (await c.call(["memory", "search", "--level", level, "--query", query]))[
        "hits"
      ];
    const shared = "marigold";
    const local = "periwinkle";
    await a.call([
      "memory",
      "add",
      "--input",
      JSON.stringify({ level: "project", text: shared }),
    ]);
    expect(await search(b, "project", shared)).toMatchObject([
      { text: { kind: "untrusted", text: shared } },
    ]);
    await a.call([
      "memory",
      "add",
      "--input",
      JSON.stringify({ level: "device", text: local }),
    ]);
    const [ownDevice, otherDevice] = await settleClients([
      search(a, "device", local),
      search(b, "device", local),
    ]);
    expect(ownDevice).toMatchObject([
      { snippet: { kind: "untrusted", text: local } },
    ]);
    expect(otherDevice).toEqual([]);
    expect(await search(b, "project", local)).toEqual([]);
    await stop();
    const offline = await b.run(["issue", "create", "--title", "Offline"]);
    expect(offline.ok ? "accepted" : offline.error.code).toBe("UNAVAILABLE");
    await start();
    const away = String((await a.issue("create", { title: "Sapphire" }))["id"]);
    const rows = (await b.issue("list"))["items"] as {
      id: string;
      title: string;
    }[];
    expect(rows.map((r) => [r.id, r.title]).sort()).toEqual(
      [
        [id, "Amber"],
        [other, "Violet"],
        [away, "Sapphire"],
      ].sort(),
    );
    const [, restored] = await settleClients([
      comments(),
      search(b, "project", shared),
    ]);
    expect(restored).toMatchObject([
      { text: { kind: "untrusted", text: shared } },
    ]);
    if (process.platform === "linux") {
      const detached = await b.issue("create", { title: "Detached" });
      await observeRefresh(b, a, port, String(detached["id"]));
    }
    await observeDelivery(a, b, origin, away, () =>
      post("revoke", { id: tokenId }),
    );
    const denied = await b.run(["issue", "create", "--title", "Denied"]);
    expect(denied.ok ? "accepted" : denied.error.code).toBe("AUTH_REVOKED");
    await a.call(["remote", "disconnect"]);
    expect(snapshot()).toEqual(before);
    expect(readdirSync(dir)).not.toContain("leak");
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    if (failed || active.size > 0) {
      const now = Date.now();
      const running = [...active.entries()].map(
        ([label, started]) => `${label}:${now - started}ms`,
      );
      process.stderr.write(
        `two-client-sync diagnostic: active=[${running.join(", ")}] trace=[${trace.join(", ")}] host=(exit ${host?.exitCode}, signal ${host?.signalCode}) output=${scrubOutput(hostOutput, dir)}\n`,
      );
    }
    await stop();
    await settleClients(clients.map((client) => client.close()));
    rmSync(dir, { recursive: true, force: true });
  }
}, 55000);

test("detached refresher keeps both roots outside the decoy home", async () => {
  const dir = mkdtempSync(join(homedir(), "forge-roots-"));
  try {
    const b = profile(dir, "decoy", []);
    const env = cloudReplyRefresherEnvironment(
      { origin: "http://127.0.0.1", home: b.home, device: "b", projects: [] },
      b.env,
    );
    const probe = await spawnCapture(
      "node",
      [
        "-e",
        `
      const { mkdirSync } = require("node:fs");
      const { join } = require("node:path");
      const root = require(process.argv[1]).daemonDeviceRoot(process.env);
      mkdirSync(join(root, "probe"), {recursive:true});
    `,
        resolve(import.meta.dirname, "../../src/assembly/daemon-protocol.ts"),
      ],
      { cwd: b.cwd, env, timeout: 3000 },
    );
    expect(probe.status).toBe(0);
    expect(readdirSync(b.home)).toEqual([]);
    expect(readdirSync(b.env.FORGE_DEVICE_ROOT)).toEqual(["probe"]);
    expect(env["FORGE_HOME"]).toBe(b.env.FORGE_HOME);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 5000);

test("session-start forwarding the default device root preserves all private paths", () => {
  const HOME = resolve("synthetic-home");
  const location = privateLocation({
    HOME,
    FORGE_DEVICE_ROOT: join(HOME, ".forge"),
  })!;
  const key = entry(Date.now());
  expect(privateRoot(location)).toBe(privateRoot(HOME));
  expect(replyCachePath(location, key)).toBe(replyCachePath(HOME, key));
  expect(replyCacheRefresherLockPath(location, key)).toBe(
    replyCacheRefresherLockPath(HOME, key),
  );
  expect(replyCacheOriginRefresherLockPath(location, key.origin)).toBe(
    replyCacheOriginRefresherLockPath(HOME, key.origin),
  );
}, 1000);

test("unset, empty, and whitespace-only FORGE_DEVICE_ROOT fall back to the default device root and never write into the project folder", () => {
  const cases = [
    { label: "unset", value: undefined, custom: false },
    { label: "empty", value: "", custom: false },
    { label: "spaces", value: "   \t ", custom: false },
    { label: "real", value: "device", custom: true },
  ] as const;
  const key = entry(Date.now());
  for (const item of cases) {
    const dir = mkdtempSync(join(tmpdir(), `forge-device-root-${item.label}-`));
    const home = join(dir, "home");
    const forgeHome = join(dir, "forge-home");
    const xdgConfigHome = join(dir, "xdg-config");
    const projectDir = join(dir, "project");
    const deviceDir = join(dir, "device");
    mkdirSync(home, { mode: 0o700 });
    mkdirSync(forgeHome, { mode: 0o700 });
    mkdirSync(xdgConfigHome, { mode: 0o700 });
    mkdirSync(projectDir, { mode: 0o700 });
    const value = item.custom ? deviceDir : item.value;
    const env: Record<string, string | undefined> = {
      HOME: home,
      USERPROFILE: home,
      FORGE_HOME: forgeHome,
      XDG_CONFIG_HOME: xdgConfigHome,
      ...(value === undefined ? {} : { FORGE_DEVICE_ROOT: value }),
    };
    const expectedPrivate = item.custom
      ? { deviceRoot: resolve(deviceDir) }
      : home;
    const expectedRoot = item.custom
      ? resolve(deviceDir)
      : join(home, ".forge");
    const savedCwd = process.cwd();
    const savedEnv = new Map<string, string | undefined>();
    for (const name of [
      "HOME",
      "USERPROFILE",
      "FORGE_HOME",
      "FORGE_DEVICE_ROOT",
      "XDG_CONFIG_HOME",
    ]) {
      savedEnv.set(name, process.env[name]);
      const next = env[name];
      if (next === undefined) delete process.env[name];
      else process.env[name] = next;
    }
    try {
      process.chdir(projectDir);
      expect(deviceRootOverride(env)).toBe(item.custom ? deviceDir : undefined);
      const location = privateLocation(env)!;
      expect(location).toEqual(expectedPrivate);
      expect(privateRoot(location)).toBe(expectedRoot);
      openCloudFiles(location).write("probe.json", "{}");
      expect(existsSync(join(expectedRoot, "cloud", "probe.json"))).toBe(true);
      expect(replyCachePath(location, key)).toBe(
        replyCachePath(expectedPrivate, key),
      );
      expect(replyCacheRefresherLockPath(location, key)).toBe(
        replyCacheRefresherLockPath(expectedPrivate, key),
      );
      expect(replyCacheOriginRefresherLockPath(location, key.origin)).toBe(
        replyCacheOriginRefresherLockPath(expectedPrivate, key.origin),
      );
      expect(daemonDeviceRoot(env)).toBe(
        item.custom ? expectedRoot : join(homedir(), ".forge"),
      );
      const refresherEnv = cloudReplyRefresherEnvironment(
        { origin: key.origin, home, device: "dev", projects: [] },
        env,
      );
      expect(refresherEnv.FORGE_DEVICE_ROOT).toBe(
        item.custom ? resolve(deviceDir) : undefined,
      );
      const tunnelEnv = tunnelEnvironment(
        {
          transport: "ssh",
          destination: "user@example.test",
          sshPort: 22,
          localPort: 18787,
          servePort: 8787,
          home,
          cwd: projectDir,
        },
        env,
      );
      expect(tunnelEnv.FORGE_DEVICE_ROOT).toBe(
        item.custom ? resolve(deviceDir) : undefined,
      );
      if (item.label === "empty" || item.label === "spaces") {
        expect(
          tunnelEnvironment(
            {
              transport: "ssh",
              destination: "user@example.test",
              sshPort: 22,
              localPort: 18787,
              servePort: 8787,
              home,
              cwd: projectDir,
            },
            { ...env, FORGE_DEVICE_ROOT: undefined, forge_device_root: value },
            "win32",
          ).FORGE_DEVICE_ROOT,
        ).toBeUndefined();
      }
      expect(readdirSync(projectDir)).toEqual([]);
      expect(deviceRootOverride({ FORGE_DEVICE_ROOT: "rel-device" })).toBe(
        "rel-device",
      );
      expect(
        privateLocation({ HOME: home, FORGE_DEVICE_ROOT: "rel-device" }),
      ).toEqual({ deviceRoot: resolve("rel-device") });
    } finally {
      process.chdir(savedCwd);
      for (const [name, previous] of savedEnv) {
        if (previous === undefined) delete process.env[name];
        else process.env[name] = previous;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }
}, 10_000);

function observeProject(
  c: ReturnType<typeof profile>,
  origin: string,
  proj: string,
  identity: string,
) {
  const env = cloudReplyRefresherEnvironment(
    {
      origin,
      home: c.home,
      device: c.env.FORGE_DEVICE_ID,
      projects: [{ identity, project: proj }],
    },
    c.env,
  );
  const child = spawn(
    "node",
    [resolve(import.meta.dirname, "sync-observer.fixture.ts")],
    { cwd: c.cwd, env, stdio: "pipe", windowsHide: true },
  );
  const closed = once(child, "close");
  const events: string[] = [];
  createInterface({ input: child.stdout }).on("line", (l) => events.push(l));
  return {
    events,
    async stop() {
      child.kill();
      await closed;
    },
  };
}

test("two distinct projects on one serve isolate issues, memory, claims, sync and revoked offline writes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "forge-two-proj-iso-"));
  const [projA, projB] = ["proj-a", "proj-b"];
  let host: ChildProcess | undefined;
  let hostOutput = "";
  const clients: ReturnType<typeof profile>[] = [];
  const observers: ReturnType<typeof observeProject>[] = [];
  const stop = async () => {
    if (!host || host.exitCode !== null || host.signalCode !== null) return;
    const exited = once(host, "close");
    host.kill("SIGKILL");
    await exited;
  };
  const hasId = (l: string, ids: string[]) =>
    (l.split(" ")[3]?.split(",") ?? []).some((id) => ids.includes(id));
  const waitPush = (events: string[], id: string) =>
    until(
      "push " + id,
      () => events.some((l) => l.startsWith("changed push ") && hasId(l, [id])),
      4500,
    );
  const regErr = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      return e;
    }
  };
  try {
    const h = profile(dir, "host", ["serve"]);
    const a = profile(dir, "alpha", ["work", "cloud", "memory"]);
    const b = profile(dir, "bravo", ["work", "cloud", "memory"]);
    a.env.FORGE_HOME = join(dir, "alpha-forge");
    const manifestB = JSON.stringify({ schema: 1, id: OTHER_PROJECT_ID });
    writeFileSync(join(b.cwd, ".forge", "project.json"), manifestB);
    clients.push(a, b);
    const port = await freePort();
    const origin = "http://127.0.0.1:" + port;
    const dataDir = join(dir, "data");
    mkdirSync(dataDir, { mode: 0o700 });
    const db = makeDatabase(join(dataDir, "serve-meta.sqlite"));
    let adminToken = "";
    try {
      const reg = new Registry(db);
      adminToken = reg.init();
      reg.register(projA, join(dataDir, projA + ".sqlite"), Date.now());
      reg.register(projB, join(dataDir, projB + ".sqlite"), Date.now());
      const dup = regErr(() =>
        reg.register(projA, join(dataDir, "dup.sqlite"), Date.now()),
      );
      expect(dup).toMatchObject({ error: { code: "INPUT_CONFLICT" } });
    } finally {
      db.close();
    }
    const start = async () => {
      hostOutput = "";
      const args = [
        bin,
        "serve",
        "start",
        "--data-dir",
        dataDir,
        "--port",
        String(port),
      ];
      host = spawn("node", args, {
        cwd: h.cwd,
        env: h.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      const cap = (c: Buffer) =>
        (hostOutput = (hostOutput + String(c)).slice(-4000));
      host.stdout?.on("data", cap);
      host.stderr?.on("data", cap);
      const ok = () =>
        fetch(origin + "/healthz", { signal: AbortSignal.timeout(500) }).then(
          (r) => r.ok,
          () => false,
        );
      await until("serve health", ok, 4500);
    };
    await start();
    const post = (p: string, route: string, body: object) =>
      request(
        { origin, project: p, adminToken },
        fetch,
        AbortSignal.timeout(10_000),
        route,
        "POST",
        JSON.stringify(body),
      ).then(valueOf);
    const mint = (p: string, d: string) =>
      post(p, "devices", { device: d, session: d, ttlMs: 7_200_000 });
    const [credA, credB, readerA] = await settleClients([
      mint(projA, "alpha"),
      mint(projB, "bravo"),
      mint(projA, "reader"),
    ]);
    const [tokenA, tokenB] = [String(credA["token"]), String(credB["token"])];
    const conn = (p: string) => [
      "remote",
      "connect",
      origin,
      "--token-stdin",
      "--project",
      p,
    ];
    await settleClients([
      a.call(conn(projA), tokenA),
      b.call(conn(projB), tokenB),
    ]);
    a.open();
    b.open();
    const holder = async (p: string, tok: string, id: string) => {
      const q = encodeURIComponent("issue:" + id.replace(/^.*-/, "work-"));
      const r = await fetch(`${origin}/p/${p}/holder?subject=${q}`, {
        headers: { authorization: `Bearer ${tok}` },
        signal: AbortSignal.timeout(10_000),
      });
      expect(r.status).toBe(200);
      return ((await r.json()) as { value: unknown }).value;
    };
    const [cA, cB] = await settleClients([
      a.issue("create", { title: "Alpha", kind: "task" }),
      b.issue("create", { title: "Bravo", kind: "task" }),
    ]);
    const [idA, idB] = [String(cA["id"]), String(cB["id"])];
    const pairs = [
      [a, b, idA, "Alpha", "cobalt-alpha"],
      [b, a, idB, "Bravo", "crimson-bravo"],
    ] as const;
    for (const [own, oth, id, title, note] of pairs) {
      expect((await own.issue("list"))["items"]).toContainEqual(
        expect.objectContaining({ id }),
      );
      expect((await oth.issue("list"))["items"]).not.toContainEqual(
        expect.objectContaining({ id }),
      );
      expect(await own.issue("show", { id })).toMatchObject({ id, title });
      expect((await oth.run(["issue", "show", "--id", id])).ok).toBe(false);
      await own.call([
        "memory",
        "add",
        "--input",
        JSON.stringify({ level: "project", text: note }),
      ]);
      const mem = ["memory", "search", "--level", "project", "--query", note];
      expect((await own.call(mem))["hits"]).toMatchObject([
        { text: { kind: "untrusted", text: note } },
      ]);
      expect((await oth.call(mem))["hits"]).toEqual([]);
    }
    await settleClients([
      a.issue("claim", { id: idA }),
      b.issue("claim", { id: idB }),
    ]);
    expect(await holder(projA, tokenA, idA)).toMatchObject({
      holder: { session: { device: "alpha" } },
    });
    expect(await holder(projB, tokenB, idB)).toMatchObject({
      holder: { session: { device: "bravo" } },
    });
    const onlyA = String(
      (await a.issue("create", { title: "Only-A", kind: "task" }))["id"],
    );
    await a.issue("claim", { id: onlyA });
    expect(await holder(projA, tokenA, onlyA)).toMatchObject({
      holder: { session: { device: "alpha" } },
    });
    expect(await holder(projB, tokenB, onlyA)).toBeNull();
    for (const [own, oth, id] of pairs) {
      expect((await oth.run(["issue", "claim", "--id", id])).ok).toBe(false);
      const cls = JSON.stringify({ id, withoutReceipt: "x" });
      expect((await oth.run(["issue", "close", "--input", cls])).ok).toBe(
        false,
      );
      expect(await own.issue("show", { id })).toMatchObject({
        id,
        status: "open",
      });
    }
    const obsA = observeProject(a, origin, projA, PROJECT_ID);
    const obsB = observeProject(b, origin, projB, OTHER_PROJECT_ID);
    observers.push(obsA, obsB);
    const hello = (o: typeof obsA) =>
      until("hello", () => o.events.some((l) => l.includes(" hello ")), 4500);
    await settleClients([hello(obsA), hello(obsB)]);
    obsA.events.length = obsB.events.length = 0;
    const mk = (c: typeof a, t: string) =>
      c
        .issue("create", { title: t, kind: "task" })
        .then((r) => String(r["id"]));
    const sA1 = await mk(a, "S-A1");
    await waitPush(obsA.events, sA1);
    const sB1 = await mk(b, "S-B1");
    await waitPush(obsB.events, sB1);
    const sA2 = await mk(a, "S-A2");
    await waitPush(obsA.events, sA2);
    expect(obsA.events.some((l) => hasId(l, [sB1]))).toBe(false);
    expect(obsB.events.some((l) => hasId(l, [sA1, sA2]))).toBe(false);
    await settleClients([obsA.stop(), obsB.stop()]);
    await a.call(["remote", "edits", "--offline", "on", "--json"]);
    await a.issue("comment", { id: idA, body: "Online" });
    await stop();
    const queued = await a.run([
      "issue",
      "comment",
      "--id",
      idA,
      "--body",
      "Queued",
    ]);
    const ref =
      queued.ok ||
      typeof queued.error.observed !== "object" ||
      !queued.error.observed
        ? undefined
        : String((queued.error.observed as { ref?: unknown }).ref);
    expect(queued.ok ? "ok" : queued.error.observed).toMatchObject({
      ref: "Q2",
      state: "waiting",
    });
    await start();
    await post(projA, "revoke", { id: String(credA["id"]) });
    const drain = await a.call(["remote", "edits", "--send", "--json"]);
    expect(drain).toMatchObject({
      delivery: "sign_in_ended",
      entries: [expect.objectContaining({ ref, state: "blocked" })],
    });
    for (const args of [
      ["issue", "comments", "--id", idA],
      ["issue", "create", "--title", "No"],
    ]) {
      const r = await a.run(args);
      expect(r.ok ? "ok" : r.error.code).toBe("AUTH_REVOKED");
    }
    const check = await fetch(`${origin}/p/${projA}/command`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${String(readerA["token"])}`,
      },
      body: JSON.stringify({
        requestId: "v",
        op: "issue.comments",
        input: { id: idA },
        context: { actor: { kind: "human", id: "v" } },
      }),
      signal: AbortSignal.timeout(10_000),
    });
    expect(check.status).toBe(200);
    const body = (await check.json()) as {
      result: { records: { value: { body: string } }[] };
    };
    expect(body.result.records.map((r) => r.value.body)).toEqual(["Online"]);
    const afterB = await mk(b, "Still up");
    expect(await b.issue("show", { id: afterB })).toMatchObject({
      title: "Still up",
    });
  } catch (error) {
    process.stderr.write(
      `two-project-isolation host=${scrubOutput(hostOutput, dir)}\n`,
    );
    throw error;
  } finally {
    await Promise.allSettled(observers.map((o) => o.stop()));
    await stop();
    await settleClients(clients.map((c) => c.close()));
    rmSync(dir, { recursive: true, force: true });
  }
}, 55_000);
