import { createHash } from "node:crypto";
import {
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
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ResultEnvelope } from "../../src/generated/types.ts";
import { freePort } from "../serve/support.ts";
import { spawnCapture } from "../spawn-capture.ts";
import { killOwned, processStartTime } from "../tools/owned-process.ts";
import {
  credentialStore,
  openCloudFiles,
} from "../../src/assembly/cloud-profile.ts";
import { entry, PROJECT_ID } from "./cloud-fixture.ts";
import { until } from "./remote-ssh-host.fixture.ts";

const bin = resolve(import.meta.dirname, "../../dist/bin/forge.js");
const project = "loopback";

function profile(dir: string, name: string, blocks: string[]) {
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
  async function run(args: string[], input?: string) {
    const out = await spawnCapture("node", [bin, ...args], {
      cwd,
      env,
      timeout: 6000,
      ...(input === undefined ? {} : { input }),
    });
    let reply: ResultEnvelope;
    try {
      reply = JSON.parse(out.stdout) as ResultEnvelope;
    } catch {
      throw new Error(
        args.slice(0, 2).join(" ") + " returned no valid envelope",
      );
    }
    expect(out.status === 0).toBe(reply.ok);
    return reply;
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
      expect(events.filter((line) => line.startsWith("changed "))).toEqual([
        "changed push " + head + " " + id,
        "changed hello " + (head + 1) + " " + id,
      ]);
      await revoke();
      await until(
        "revocation close",
        () => events.includes("close 4401"),
        4500,
      );
      const count = events.length;
      await update("Revoked sapphire", 3);
      expect(events.slice(count)).toEqual([]);
      expect(cached("Away sapphire")).toBe(true);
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
  async function stop() {
    if (!host || host.exitCode !== null || host.signalCode !== null) return;
    const exited = once(host, "close");
    host.kill("SIGKILL");
    await exited;
  }
  try {
    const h = profile(dir, "host", ["serve"]);
    const [a, b] = [
      profile(dir, "alpha", ["work", "cloud", "memory"]),
      profile(dir, "bravo", ["work", "cloud", "memory"]),
    ] as const;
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
    const data = ["--data-dir", join(dir, "data")];
    const admin = (...args: string[]) => h.call(["serve", ...args, ...data]);
    const initialized = await admin("init");
    await admin("register", "--project", project);
    async function start() {
      host = spawn(
        "node",
        [
          "--require",
          observer,
          bin,
          "serve",
          "start",
          ...data,
          "--port",
          String(port),
        ],
        { cwd: h.cwd, env: h.env, stdio: "ignore", windowsHide: true },
      );
      await until(
        "serve health",
        () =>
          fetch(origin + "/healthz", { signal: AbortSignal.timeout(500) }).then(
            (r) => r.ok,
            () => false,
          ),
        4500,
      );
    }
    await start();
    let tokenId = "";
    for (const c of [a, b]) {
      const minted = await admin(
        "device",
        "mint",
        "--project",
        project,
        "--device",
        c.env.FORGE_DEVICE_ID,
        "--session",
        c.env.FORGE_SESSION,
        "--ttl-ms",
        "7200000",
      );
      if (typeof minted["token"] !== "string")
        throw new Error("Missing device credential");
      if (c === b) tokenId = String(minted["id"]);
      await c.call(
        ["remote", "connect", origin, "--token-stdin", "--project", project],
        minted["token"],
      );
    }
    expect(snapshot()).toEqual(before);
    const connectedRoot = a.env.FORGE_DEVICE_ROOT;
    a.env.FORGE_DEVICE_ROOT = join(dir, "empty-device");
    const refused = await a.run(["issue", "list"]);
    expect(refused.ok ? "" : refused.error.message).toContain(
      "FORGE_DEVICE_ROOT",
    );
    expect(readdirSync(join(a.cwd, ".forge"))).not.toContain("state.sqlite");
    a.env.FORGE_DEVICE_ROOT = connectedRoot;
    async function exchange(writer: typeof a, reader: typeof b, title: string) {
      const created = await writer.issue("create", { title, kind: "task" });
      const id = String(created["id"]);
      expect((await reader.issue("list"))["items"]).toContainEqual(
        expect.objectContaining({ id, title }),
      );
      expect(await reader.issue("show", { id })).toMatchObject({ id, title });
      return id;
    }
    const id = await exchange(a, b, "Amber");
    const other = await exchange(b, a, "Indigo");
    const body = "Shared observation";
    await b.issue("comment", { id, body });
    const comments = async () =>
      expect((await a.issue("comments", { id }))["records"]).toMatchObject([
        { value: { body } },
      ]);
    await comments();
    const claim = ["issue", "claim", "--id", id];
    const replies = await Promise.all([a.run(claim), b.run(claim)]);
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
    expect(await search(a, "device", local)).toMatchObject([
      { snippet: { kind: "untrusted", text: local } },
    ]);
    expect(await search(b, "device", local)).toEqual([]);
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
    await comments();
    expect(await search(b, "project", shared)).toMatchObject([
      { text: { kind: "untrusted", text: shared } },
    ]);
    if (process.platform === "linux") {
      const detached = await b.issue("create", { title: "Detached" });
      await observeRefresh(b, a, port, String(detached["id"]));
      await observeDelivery(a, b, origin, away, async () => {
        const response = await fetch(origin + "/p/" + project + "/revoke", {
          method: "POST",
          redirect: "error",
          headers: {
            authorization: "Bearer " + String(initialized["adminToken"]),
            "content-type": "application/json",
          },
          body: JSON.stringify({ id: tokenId }),
          signal: AbortSignal.timeout(3000),
        });
        expect(response.status).toBe(200);
      });
    }
    await a.call(["remote", "disconnect"]);
    expect(snapshot()).toEqual(before);
    expect(readdirSync(dir)).not.toContain("leak");
  } finally {
    await stop();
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
