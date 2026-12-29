import { expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import WebSocket from "ws";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { freePort } from "../serve/support.ts";
import { commandReply } from "./command-reply.fixture.ts";
import { spawnCapture } from "../spawn-capture.ts";
import { PROJECT_ID } from "./cloud-fixture.ts";
import { until } from "./remote-ssh-host.fixture.ts";

const bin = resolve(import.meta.dirname, "../../dist/bin/forge.js");
const project = "loopback";

const testLimit = 30000;
const cleanupReserve = 2000;

function remaining(deadline: number) {
  const ms = Math.floor(deadline - performance.now());
  if (ms <= 0) throw new Error("Deadline exceeded");
  return ms;
}

async function bounded<T>(deadline: number, work: () => Promise<T>) {
  const ms = remaining(deadline);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Deadline exceeded")), ms);
      }),
      work(),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function profile(
  dir: string,
  name: string,
  blocks: string[],
  command: <T>(run: (timeout: number) => Promise<T>) => Promise<T>,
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
    SystemRoot: process.env.SystemRoot,
    HOME: home,
    USERPROFILE: join(dir, name + "-profile"),
    XDG_CONFIG_HOME: join(dir, name + "-config"),
    FORGE_HOME: join(dir, name + "-forge"),
    FORGE_DEVICE_ROOT: join(dir, name + "-device"),
    FORGE_DEVICE_ID: name,
    FORGE_SESSION: name,
    FORGE_DAEMON: "0",
    FORGE_CLOUD_REPLY_REFRESH_DISABLE: "1",
  };
  async function run(args: string[], input?: string) {
    return command(async (timeout) => {
      const out = await spawnCapture("node", [bin, ...args], {
        timeout,
        cwd,
        env,
        ...(input === undefined ? {} : { input }),
      });
      return commandReply(args, out);
    });
  }
  async function call(args: string[], input?: string) {
    const reply = await run(args, input);
    if (!reply.ok) throw new Error("Command failed: " + reply.error.code);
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

function observe(origin: string, token: string) {
  const socket = new WebSocket(
    origin.replace("http:", "ws:") + "/p/" + project + "/sync",
    {
      headers: { authorization: "Bearer " + token },
    },
  );
  let changes = 0;
  socket.on("message", () => {
    changes += 1;
  });
  const closed = new Promise<number>((resolve) => {
    socket.once("close", resolve);
    socket.on("error", () => resolve(-1));
  });
  const opened = new Promise<boolean>((resolve) => {
    socket.once("open", () => resolve(true));
    void closed.then(() => resolve(false));
  });
  return { socket, changes: () => changes, closed, opened };
}

test(
  "standalone revocation releases a lease without interrupting another client",
  async () => {
    const startTime = performance.now();
    const deadline = startTime + testLimit - cleanupReserve;
    const timings: string[] = [];
    const failures: string[] = [];
    let firstError: unknown;
    let phase = "setup";
    let since = startTime;
    function record(failed = false) {
      const elapsed = Math.round(performance.now() - since);
      const entry = phase + " " + elapsed + "ms";
      if (failed) failures.push(entry);
      else timings.push(entry);
      phase = "";
    }
    function begin(label: string) {
      if (phase) record();
      phase = label;
      since = performance.now();
    }
    const steps = [
      "initialize host",
      "register project",
      "mint alpha",
      "connect alpha",
      "mint bravo",
      "connect bravo",
      "create first",
      "create second",
      "claim second",
      "claim first",
      "revoke bravo",
      "update first",
      "verify denial",
      "claim released lease",
    ];
    let index = 0;
    async function command<T>(run: (timeout: number) => Promise<T>) {
      begin("commands " + (steps[index++] ?? "unknown"));
      return bounded(deadline, () => run(remaining(deadline)));
    }
    const observers: ReturnType<typeof observe>[] = [];
    let dir: string | undefined;
    let host: ChildProcess | undefined;
    let exited: Promise<void> | undefined;
    let hostError = false;
    try {
      dir = mkdtempSync(join(homedir(), "forge-sync-"));
      const h = profile(dir, "host", ["serve"], command);
      const [a, b] = [
        profile(dir, "alpha", ["work", "cloud", "memory"], command),
        profile(dir, "bravo", ["work", "cloud", "memory"], command),
      ] as const;
      const port = await bounded(deadline, freePort);
      const origin = "http://127.0.0.1:" + port;
      const data = ["--data-dir", join(dir, "data")];
      const admin = (...args: string[]) => h.call(["serve", ...args, ...data]);
      await admin("init");
      await admin("register", "--project", project);
      {
        begin("health");
        remaining(deadline);
        const child = spawn(
          "node",
          [bin, "serve", "start", ...data, "--port", String(port)],
          { cwd: h.cwd, env: h.env, stdio: "ignore", windowsHide: true },
        );
        host = child;
        exited = new Promise<void>((resolve) => {
          child.once("close", () => resolve());
          child.on("error", () => {
            hostError = true;
          });
        });
        const healthDeadline = Math.min(deadline, performance.now() + 4500);
        await until(
          "serve health",
          () =>
            fetch(origin + "/healthz", {
              signal: AbortSignal.timeout(
                Math.min(500, remaining(healthDeadline)),
              ),
            }).then(
              (r) => !hostError && r.ok,
              () => false,
            ),
          remaining(healthDeadline),
        );
      }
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
        begin(c === a ? "sockets alpha open" : "sockets bravo open");
        const observer = observe(origin, minted["token"]);
        observers.push(observer);
        expect(await bounded(deadline, () => observer.opened)).toBe(true);
        if (c === b) tokenId = String(minted["id"]);
        await c.call(
          ["remote", "connect", origin, "--token-stdin", "--project", project],
          minted["token"],
        );
      }
      const id = String((await a.issue("create", { title: "First" }))["id"]);
      const other = String(
        (await b.issue("create", { title: "Second" }))["id"],
      );
      await b.issue("claim", { id: other });
      await a.issue("claim", { id });
      const kept = observers[0]!;
      const removed = observers[1]!;
      begin("notifications both");
      await until(
        "both devices receive changes",
        () =>
          Promise.resolve(
            kept.changes() > 0 && removed.changes() === kept.changes(),
          ),
        Math.min(2000, remaining(deadline)),
      );
      const before = kept.changes();
      begin("sockets before revoke");
      expect(removed.socket.readyState).toBe(WebSocket.OPEN);
      await admin("device", "revoke", "--project", project, "--id", tokenId);
      await a.issue("update", { id, title: "Changed", expectRevision: 1 });
      begin("notifications alpha");
      await until(
        "remaining device receives update",
        () => Promise.resolve(kept.changes() > before),
        Math.min(2000, remaining(deadline)),
      );
      begin("sockets bravo close");
      expect(await bounded(deadline, () => removed.closed)).toBe(4401);
      begin("notifications bravo stopped");
      expect(removed.changes()).toBe(before);
      begin("sockets alpha still open");
      expect(kept.socket.readyState).toBe(WebSocket.OPEN);
      begin("sockets alpha close");
      kept.socket.close();
      expect(await bounded(deadline, () => kept.closed)).not.toBe(-1);
      const denied = await b.run(["issue", "create", "--title", "Denied"]);
      expect(denied.ok ? "accepted" : denied.error.code).toBe("AUTH_REVOKED");
      await a.issue("claim", { id: other });
    } catch (error) {
      firstError ??= error;
      record(true);
      if (error instanceof Error && error.message === "Deadline exceeded")
        failures.push("deadline exceeded");
    } finally {
      begin("sockets terminate");
      for (const { socket } of observers) {
        try {
          if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
        } catch {
          failures.push("sockets terminate");
        }
      }
      begin("host stop");
      try {
        if (host && host.exitCode === null && host.signalCode === null) {
          host.kill("SIGKILL");
          if (exited) await bounded(startTime + testLimit - 500, () => exited!);
        }
        if (hostError) record(true);
      } catch {
        record(true);
      }
      begin("removal");
      try {
        if (dir) rmSync(dir, { recursive: true, force: true });
      } catch {
        record(true);
      }
    }
    if (phase) record();
    if (failures.length) {
      const exit = host
        ? (host.exitCode ?? host.signalCode ?? "pending")
        : "not started";
      throw new Error(
        "Failed: " +
          failures.join(", ") +
          "; completed: " +
          timings.join(", ") +
          "; host exit: " +
          exit,
        { cause: firstError },
      );
    }
  },
  testLimit,
);
