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
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ResultEnvelope } from "../../src/generated/types.ts";
import { freePort } from "../serve/support.ts";
import { spawnCapture } from "../spawn-capture.ts";

import { PROJECT_ID } from "./cloud-fixture.ts";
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
    USERPROFILE: join(dir, name + "-profile"),
    FORGE_HOME: join(dir, name + "-forge"),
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
test.if(process.env["FORGE_IDLE_COST"] === "1")(
  "serve idle cost and cache refresh",
  async () => {
    const dir = mkdtempSync(join(homedir(), "forge-sync-"));
    let id = "";
    const clients: { db: Database; events: string[] }[] = [];
    const kids: ChildProcess[] = [];
    let host: ChildProcess | undefined;
    async function stop() {
      if (!host || host.exitCode !== null || host.signalCode !== null) return;
      const exited = once(host, "close");
      host.kill("SIGKILL");
      await exited;
    }
    try {
      const h = profile(dir, "host", ["serve"]);
      const a = profile(dir, "writer", ["work", "cloud"]),
        metrics = join(dir, "metrics");
      const port = await freePort();
      const origin = "http://127.0.0.1:" + port;
      const data = ["--data-dir", join(dir, "data")];
      const admin = (...args: string[]) => h.call(["serve", ...args, ...data]);
      await admin("init");
      await admin("register", "--project", project);
      async function start() {
        host = spawn(
          "node",
          [bin, "serve", "start", ...data, "--port", String(port)],
          {
            cwd: h.cwd,
            env: {
              ...h.env,
              WS: resolve("node_modules/ws"),
              METRICS: metrics,
              NODE_OPTIONS:
                "--require=" +
                resolve(import.meta.dirname, "idle-cost-probe.cjs"),
            },
            stdio: "ignore",
            windowsHide: true,
          },
        );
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
      }
      await start();
      for (let i = 0; i <= 16; i++) {
        const c = i === 0 ? a : profile(dir, "dev" + i, ["work", "cloud"]);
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
        await c.call(
          ["remote", "connect", origin, "--token-stdin", "--project", project],
          minted["token"],
        );
        if (!i) {
          id = String(
            (await a.issue("create", { title: "Blue", kind: "task" }))["id"],
          );
          await a.issue("claim", { id });
          continue;
        }
        const b = c;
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
          [resolve(import.meta.dirname, "idle-cost-observer.fixture.ts")],
          { cwd: b.cwd, env: { ...b.env, ...env }, stdio: "pipe" },
        );
        kids.push(child);
        const events: string[] = [];
        createInterface({ input: child.stdout }).on("line", (line) => {
          events.push(line);
        });
        await until(
          "initial hello",
          () => events.some((line) => line.includes(" hello ")),
          4500,
        );
        const folder = join(b.home, ".forge", "cache", "cloud");
        const files = readdirSync(folder).filter((file) =>
          file.endsWith(".sqlite"),
        );
        expect(files).toHaveLength(1);
        const db = new Database(join(folder, files[0]!), { readonly: true });
        clients.push({ db, events });
        async function snapshot() {
          host!.kill("SIGUSR2");
          await Bun.sleep(100);
          return JSON.parse(
            readFileSync(metrics, "utf8").trim().split("\n").at(-1)!,
          ) as Record<string, number> & { rss: number; requests: number };
        }
        if ([1, 4, 16].includes(i)) {
          await Bun.sleep(1000);
          const start = await snapshot();
          await Bun.sleep(60000);
          const end = await snapshot();
          console.log(
            i,
            start.rss,
            JSON.stringify(
              Object.fromEntries(
                Object.keys(end).map((k) => [k, end[k]! - start[k]!]),
              ),
            ),
          );
          if (i === 16) {
            for (const x of clients) x.events.length = 0;
            const t = performance.now();
            await a.issue("update", { id, title: "Red", expectRevision: 1 });
            console.log("update", performance.now() - t);
            console.log(
              await Promise.all(
                clients.map(async (x) => {
                  for (let j = 0; j < 1000; j++) {
                    if (
                      x.db
                        .query(
                          "SELECT 1 FROM replies WHERE op='issue.show' AND json_extract(result,'$.title')='Red'",
                        )
                        .get()
                    )
                      return Math.round(performance.now() - t);
                    await Bun.sleep(10);
                  }
                  return -1;
                }),
              ),
            );
            console.log(
              "fetch",
              clients.map((x) => x.events.filter((e) => e === "fetch").length),
              (await snapshot()).requests - end.requests,
            );
          }
        }
      }
    } finally {
      for (const x of clients) x.db.close();
      for (const c of kids)
        if (c.exitCode === null && c.signalCode === null) {
          const done = once(c, "close");
          c.kill();
          await done;
        }
      await stop();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  330000,
);
