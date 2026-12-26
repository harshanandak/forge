import { cloudReplyRefresherEnvironment } from "../../src/assembly/cloud-refresher-launch.ts";
import { expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, freemem } from "node:os";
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
        args.slice(0, 2).join(" ") +
          " failed: " +
          reply.error.code +
          (reply.error.code === "STORAGE_LIMIT_EXCEEDED"
            ? reply.error.message
            : ""),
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
test.if(process.env["FORGE_REHEARSAL"] === "1")(
  "four client offline restore rehearsal",
  async () => {
    const watchers = new Map<number, ChildProcess>();
    const dir = mkdtempSync(join(homedir(), "forge-sync-"));
    let host: ChildProcess | undefined;
    async function disconnect(i: number) {
      const child = watchers.get(i);
      watchers.delete(i);
      if (child && child.exitCode === null && child.signalCode === null) {
        const done = once(child, "close");
        child.kill();
        await done;
      }
    }
    async function stop() {
      if (!host || host.exitCode !== null || host.signalCode !== null) return;
      const exited = once(host, "close");
      host.kill("SIGKILL");
      await exited;
    }
    try {
      const h = profile(dir, "host", ["serve"]);
      const clients = Array.from({ length: 4 }, (_, i) =>
        profile(dir, "client" + i, ["work", "cloud"]),
      );
      const reader = profile(dir, "audit", ["work", "cloud"]);
      const port = await freePort();
      const origin = "http://127.0.0.1:" + port;
      let data = ["--data-dir", join(dir, "data")];
      const admin = (...args: string[]) => h.call(["serve", ...args, ...data]);
      await admin("init");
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
      const credentials = new Map<typeof reader, string>();
      for (const c of [...clients, reader]) {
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
        credentials.set(c, minted["token"]);
        await c.call(
          ["remote", "connect", origin, "--token-stdin", "--project", project],
          minted["token"],
        );
      }
      async function connect(i: number) {
        const c = clients[i]!;
        await c.issue("list");
        const env = cloudReplyRefresherEnvironment(
          {
            origin,
            home: c.home,
            device: c.env.FORGE_DEVICE_ID,
            projects: [{ identity: PROJECT_ID, project }],
          },
          c.env,
        );
        const module = resolve(
          import.meta.dirname,
          "../../src/assembly/cloud-refresher-process.ts",
        );
        watchers.set(
          i,
          spawn(
            "node",
            [
              "--input-type=module",
              "-e",
              `import {runCloudReplyRefresherProcess} from ${JSON.stringify(module)}; await runCloudReplyRefresherProcess()`,
            ],
            { cwd: c.cwd, env: { ...c.env, ...env }, stdio: "ignore" },
          ),
        );
      }
      const expected = new Map<string, string>();
      let sequence = 0;
      async function cycle(i: number) {
        const c = clients[i]!;
        const title = "rehearsal-" + i + "-" + ++sequence;
        const id = String(
          (await c.issue("create", { title, kind: "task" }))["id"],
        );
        expect(expected.has(id)).toBe(false);
        expected.set(id, title);
        await c.issue("claim", { id, ttlSeconds: 9 });
        await c.issue("renew", { id, ttlSeconds: 9 });
        await c.issue("comment", { id, body: title });
        await c.issue("close", { id, withoutReceipt: "Local rehearsal" });
      }
      const seconds = Number(process.env["REHEARSAL_SECONDS"] ?? 300);
      const began = performance.now();
      await cycle(0);
      for (const i of clients.keys()) await connect(i);
      let round = 0,
        offline = false,
        restored = false,
        rejoined = false;
      while (
        (round < 7 && performance.now() - began < seconds * 1000) ||
        !rejoined ||
        !restored
      ) {
        const elapsed = (performance.now() - began) / 1000;
        if (!offline && elapsed >= seconds * 0.22) {
          await disconnect(3);
          offline = true;
        } else if (offline && !rejoined && elapsed >= seconds * 0.36) {
          await connect(3);
          rejoined = true;
        }
        if (!restored && elapsed >= seconds * 0.55) {
          await stop();
          const backup = join(dir, "snapshot");
          await admin("backup", "--out", backup);
          data = ["--data-dir", join(dir, "restored")];
          await admin("restore", "--from", backup);
          await start();
          restored = true;
        }
        const active = Array.from(clients.keys()).filter(
          (i) => i !== 3 || !offline || rejoined,
        );
        await Promise.all(
          active.map(async (i) => {
            const child = watchers.get(i);
            if (!child || child.exitCode !== null || child.signalCode !== null)
              await connect(i);
            else await clients[i]!.issue("list");
          }),
        );
        const agents = round > 0 && freemem() > 1024 ** 3 ? 2 : 1;
        const results = await Promise.allSettled(
          Array.from({ length: agents }, () => active.map(cycle)).flat(),
        );
        for (const r of results) if (r.status === "rejected") throw r.reason;
        console.log(
          "round",
          ++round,
          "issues",
          expected.size,
          "elapsed",
          Math.round(elapsed),
          "agents",
          agents,
        );
        if (round < 7) {
          const next = began + round * seconds * 160;
          while (next - performance.now() > 17000) {
            await Bun.sleep(15000);
            await Promise.all(active.map((i) => clients[i]!.issue("list")));
          }
          await Bun.sleep(Math.max(0, next - performance.now()));
        }
      }
      expect(restored).toBe(true);
      const t = performance.now();
      const list = async (c: typeof reader) => {
        const result = await c.issue("list", { limit: 1000 });
        expect(result["truncated"]).toBe(false);
        return result["items"] as {
          id: string;
          title: string;
          status: string;
        }[];
      };
      const [truth, ...copies] = await Promise.all(
        [reader, ...clients].map(async (c) => {
          const items = await list(c);
          console.log(
            c.env.FORGE_DEVICE_ID,
            "read ms",
            Math.round(performance.now() - t),
          );
          return items;
        }),
      );
      expect(truth).toHaveLength(expected.size);
      for (const row of truth!) {
        expect(expected.get(row.id)).toBe(row.title);
        expect(row.status).toBe("closed");
      }
      for (const copy of copies) expect(copy).toEqual(truth!);
      for (const [id, title] of expected) {
        const comments = await Promise.all(
          [reader, ...clients].map(async (c) => {
            const response = await fetch(
              origin + "/p/" + project + "/command",
              {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  authorization: "Bearer " + credentials.get(c),
                },
                body: JSON.stringify({
                  requestId: crypto.randomUUID(),
                  op: "issue.comments",
                  input: { id },
                  context: {
                    actor: { kind: "agent", id: c.env.FORGE_DEVICE_ID },
                  },
                }),
              },
            );
            expect(response.status).toBe(200);
            return (
              (await response.json()) as { result: { records: unknown[] } }
            ).result.records;
          }),
        );
        expect(comments[0]).toMatchObject([{ value: { body: title } }]);
        for (const records of comments.slice(1))
          expect(records).toEqual(comments[0]!);
      }
      console.log("verified", expected.size, "issues and comments");
    } finally {
      await Promise.all([...watchers.keys()].map(disconnect));
      await stop();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  350000,
);
