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

async function settle<T extends readonly unknown[]>(tasks: readonly [...T]) {
  try {
    return await Promise.all(tasks);
  } catch (first) {
    await Promise.allSettled(tasks);
    throw first;
  }
}

function profile(
  dir: string,
  name: string,
  blocks: string[],
  command: <T>(
    label: string,
    run: (timeout: number) => Promise<T>,
  ) => Promise<T>,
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
  async function run(label: string, args: string[], input?: string) {
    return command(label, async (timeout) => {
      const out = await spawnCapture("node", [bin, ...args], {
        timeout,
        cwd,
        env,
        ...(input === undefined ? {} : { input }),
      });
      return commandReply(args, out);
    });
  }
  async function call(label: string, args: string[], input?: string) {
    const reply = await run(label, args, input);
    if (!reply.ok) throw new Error("Command failed: " + reply.error.code);
    return reply.result as Record<string, unknown>;
  }
  return {
    cwd,
    env,
    home,
    run,
    call,
    issue: (label: string, verb: string, input: object = {}) =>
      call(label, ["issue", verb, "--input", JSON.stringify(input)]),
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
    async function command<T>(
      label: string,
      run: (timeout: number) => Promise<T>,
    ) {
      const started = performance.now();
      let failed = false;
      try {
        return await bounded(deadline, () => run(remaining(deadline)));
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        const entry =
          "commands " +
          label +
          " " +
          Math.round(performance.now() - started) +
          "ms";
        if (failed) failures.push(entry);
        else timings.push(entry);
      }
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
      const admin = (label: string, ...args: string[]) =>
        h.call(label, ["serve", ...args, ...data]);
      await admin("initialize host", "init");
      await admin("register project", "register", "--project", project);
      const startHost = async () => {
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
      };
      const mint = (c: typeof a, label: string) =>
        admin(
          label,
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
      const [, mintedA, mintedB] = await settle([
        startHost(),
        mint(a, "mint alpha"),
        mint(b, "mint bravo"),
      ]);
      const tokenA = mintedA["token"];
      const tokenB = mintedB["token"];
      if (typeof tokenA !== "string" || typeof tokenB !== "string")
        throw new Error("Missing device credential");
      const tokenId = String(mintedB["id"]);
      begin("sockets open");
      const kept = observe(origin, tokenA);
      const removed = observe(origin, tokenB);
      observers.push(kept, removed);
      const [openedA, openedB] = await settle([
        bounded(deadline, () => kept.opened),
        bounded(deadline, () => removed.opened),
        a.call(
          "connect alpha",
          ["remote", "connect", origin, "--token-stdin", "--project", project],
          tokenA,
        ),
        b.call(
          "connect bravo",
          ["remote", "connect", origin, "--token-stdin", "--project", project],
          tokenB,
        ),
      ]);
      expect(openedA).toBe(true);
      expect(openedB).toBe(true);
      const [id, other] = await settle([
        (async () => {
          const created = String(
            (await a.issue("create first", "create", { title: "First" }))["id"],
          );
          await a.issue("claim first", "claim", { id: created });
          return created;
        })(),
        (async () => {
          const created = String(
            (await b.issue("create second", "create", { title: "Second" }))[
              "id"
            ],
          );
          await b.issue("claim second", "claim", { id: created });
          return created;
        })(),
      ]);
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
      await admin(
        "revoke bravo",
        "device",
        "revoke",
        "--project",
        project,
        "--id",
        tokenId,
      );
      const [, denied] = await settle([
        a.issue("update first", "update", {
          id,
          title: "Changed",
          expectRevision: 1,
        }),
        b.run("verify denial", ["issue", "create", "--title", "Denied"]),
      ]);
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
      expect(denied.ok ? "accepted" : denied.error.code).toBe("AUTH_REVOKED");
      await a.issue("claim released lease", "claim", { id: other });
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
