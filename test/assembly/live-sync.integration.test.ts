import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { powerShellArgs } from "../powershell.ts";
import {
  processStartTime,
  whileWindowsIdIsHeld,
} from "../tools/owned-process.ts";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replyCacheOriginRefresherLockPath } from "../../src/adapters/store-sqlite/reply-cache.ts";
import { hidesCommandWindow } from "../../src/adapters/process/windows-launch.ts";
import { freePort } from "../serve/support.ts";
import { until } from "./remote-ssh-host.fixture.ts";
import { CLOUD_REPLY_REFRESH_HOT_WINDOW_MS } from "../../src/assembly/cloud-refresher.ts";
import { bin, profile, project } from "./sync-client.fixture.ts";
import { syncProxy } from "./live-sync-proxy.fixture.ts";

function refresherOwner(lock: string) {
  if (!existsSync(lock)) return;
  return readdirSync(lock).find((name) =>
    /^owner-[1-9]\d*-[a-f0-9-]{36}$/.test(name),
  );
}

async function stopRefresher(lock: string, owner: string | undefined) {
  const markers = new Set(
    [owner, refresherOwner(lock)].filter((name) => name !== undefined),
  );

  if (!markers.size && existsSync(lock))
    throw new Error("Missing refresher owner");
  const results = await Promise.allSettled(
    [...markers].map((marker) => stopOwner(lock, marker)),
  );
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
  }
}

async function stopOwner(lock: string, marker: string) {
  const pid = Number(marker.split("-")[1]);
  const gone = () => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
      throw error;
    }
  };
  if (!existsSync(join(lock, marker))) {
    await until("detached refresher exit", gone, 3000);
    return;
  }
  if (process.platform === "win32") {
    whileWindowsIdIsHeld(pid, () => {
      const started = processStartTime(pid)?.split(":")[1];
      const path = join(lock, marker);
      if (!started || !existsSync(path)) return false;
      const created = statSync(path, { bigint: true }).birthtimeNs;
      const epoch = 116444736000000000n;
      if ((BigInt(started) - epoch) * 100n > created) return false;
      const query = `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`;
      const result = spawnSync("powershell.exe", powerShellArgs(query), {
        encoding: "utf8",
        windowsHide: true,
        timeout: 3000,
      });
      return (
        result.status === 0 &&
        result.stdout.includes(join("bin", "cloud-reply-refresher.js")) &&
        existsSync(path) &&
        !gone() &&
        process.kill(pid, "SIGKILL")
      );
    });
  } else if (!gone()) process.kill(pid, "SIGKILL");
  await until("detached refresher exit", gone, 3000);
}

test("built CLI refresher receives a push, replays one missed change and loses access on revoke", async () => {
  expect(hidesCommandWindow(undefined)).toBe(true);
  const dir = mkdtempSync(join(tmpdir(), "forge-sync-"));
  let proxy: ReturnType<typeof syncProxy> | undefined;
  let lock = "";
  let owner: string | undefined;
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
    const data = ["--data-dir", join(dir, "data")];
    const admin = (...args: string[]) => h.call(["serve", ...args, ...data]);
    const initialized = await admin("init");
    await admin("register", "--project", project);
    async function start() {
      host = spawn(
        "node",
        [bin, "serve", "start", ...data, "--port", String(port)],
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
    const deviceRoot = b.env.FORGE_DEVICE_ROOT;
    const folder = join(deviceRoot, "cache", "cloud");
    const cacheFiles = () =>
      readdirSync(folder).filter((name) => name.endsWith(".sqlite"));
    const readReplies = () => {
      const cache = new Database(join(folder, cacheFiles()[0]!));
      try {
        cache.run("PRAGMA busy_timeout = 1000");
        cache.run("UPDATE replies SET read_at = ?", [Date.now()]);
      } finally {
        cache.close();
      }
    };
    proxy = syncProxy(origin, readReplies);
    lock = replyCacheOriginRefresherLockPath({ deviceRoot }, proxy.origin);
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
        [
          "remote",
          "connect",
          c === b ? proxy.origin : origin,
          "--token-stdin",
          "--project",
          project,
        ],
        minted["token"],
      );
    }

    const { events, changes } = proxy;
    const id = String(
      (await a.issue("create", { title: "Amber", kind: "task" }))["id"],
    );
    await a.issue("claim", { id });
    b.env.FORGE_CLOUD_REPLY_REFRESH_DISABLE = "0";
    expect(await b.issue("show", { id })).toMatchObject({ title: "Amber" });
    await until(
      "hello reply",
      () => events.join().includes("replay,fetch"),
      6000,
    );
    owner = refresherOwner(lock);
    expect(owner).toBeDefined();
    const files = cacheFiles();
    expect(files).toHaveLength(1);
    const db = new Database(join(folder, files[0]!), { readonly: true });
    try {
      const cached = (title: string) =>
        !!db
          .query(
            "SELECT 1 FROM replies WHERE op = 'issue.show' AND json_extract(result, '$.id') = ? AND json_extract(result, '$.title') = ?",
          )
          .get(id, title);
      const update = (title: string, expectRevision: number) =>
        a.issue("update", { id, title, expectRevision });
      const repliesUnread = () =>
        until(
          "replies no longer read",
          () =>
            !db
              .query("SELECT 1 FROM replies WHERE read_at >= ?")
              .get(Date.now() - CLOUD_REPLY_REFRESH_HOT_WINDOW_MS),
          4000,
        );
      expect(cached("Amber")).toBe(true);
      events.length = 0;
      changes.length = 0;
      const start = performance.now();
      await update("Live", 1);
      await until("pushed cache", () => cached("Live"), 4000);
      console.log("push ms", Math.round(performance.now() - start), events);
      expect(events).toEqual(["push", "fetch"]);
      const head = changes[0]!.head;
      proxy.cut();
      await until(
        "disconnect",
        () => events.some((e) => e.startsWith("close ")),
        2000,
      );
      await update("Away", 2);
      expect(cached("Live")).toBe(true);
      await repliesUnread();
      events.length = 0;
      const resume = performance.now();
      proxy.resume();
      await until("replayed cache", () => cached("Away"), 6000);
      console.log(
        "reconnect ms",
        Math.round(performance.now() - resume),
        events,
      );
      expect(events[0]).toBe("replay");
      expect(new Set(events.slice(1))).toEqual(new Set(["fetch"]));
      await repliesUnread();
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

      await until("revocation", () => events.includes("close 4401"), 5000);
      const count = events.length;
      await update("Revoked", 3);
      expect(events.slice(count)).toEqual([]);
      expect(cached("Away")).toBe(true);
      expect(changes.map(({ head, issues }) => [head, issues])).toEqual([
        [head, [id]],
        [head + 1, [id]],
      ]);
    } finally {
      db.close();
    }
  } finally {
    try {
      await stopRefresher(lock, owner);
    } finally {
      await proxy?.stop();
      await stop();
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}, 55000);
