import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  readdirSync,
  mkdirSync,
  mkdtempSync,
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
    FORGE_HOME: join(home, "forge"),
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

test("deep sync", async () => {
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
    const data = ["--data-dir", join(dir, "data")];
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
          fetch(origin + "/healthz", { signal: AbortSignal.timeout(500) }).then(
            (r) => r.ok,
            () => false,
          ),
        4500,
      );
    }
    await start();
    const ids: string[] = [];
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
        c === b && process.env["AREA"] === "expire" ? "3000" : "7200000",
      );
      if (typeof minted["token"] !== "string")
        throw new Error("Missing device credential");
      ids.push(String(minted["id"]));
      await c.call(
        ["remote", "connect", origin, "--token-stdin", "--project", project],
        minted["token"],
      );
    }
    const create = async (c: typeof a, title: string) =>
      String((await c.issue("create", { title, kind: "task" }))["id"]);
    const id = await create(a, "seed");
    const pair = async (verb: string, input: object) =>
      Promise.all(
        [a, b].map((c) =>
          c
            .run(["issue", verb, "--input", JSON.stringify(input)])
            .then((r) =>
              r.ok
                ? "ok"
                : r.error.code === "UNKNOWN_COMMAND"
                  ? r.error.message
                  : r.error.code,
            ),
        ),
      );
    const area = process.env["AREA"] ?? "race";
    function cached(title: string, revision: number) {
      const folder = join(b.home, ".forge", "cache", "cloud");
      const files = readdirSync(folder).filter((f) => f.endsWith(".sqlite"));
      expect(files).toHaveLength(1);
      const db = new Database(join(folder, files[0]!), { readonly: true });
      try {
        expect(
          db
            .query(
              "SELECT json_extract(result,'$.title') AS title, json_extract(result,'$.revision') AS revision FROM replies WHERE op='issue.show' AND json_extract(result,'$.id')=?",
            )
            .all(id),
        ).toEqual([{ title, revision }]);
      } finally {
        db.close();
      }
    }
    if (area === "skew") {
      let revision = 1;
      const expected: string[] = [];
      for (const minutes of [-5, 5, -1440, 1440]) {
        const hook = join(dir, "clock.cjs");
        writeFileSync(
          hook,
          `const Real=Date;global.Date=class extends Real{static now(){return Real.now()+${minutes * 60000}}constructor(...a){super(...(a.length?a:[global.Date.now()]))}}`,
        );
        const env: NodeJS.ProcessEnv = b.env;
        env.NODE_OPTIONS = "--require=" + hook;
        const title = "clock" + minutes;
        const claim = await b.run(["issue", "claim", "--id", id]);
        console.log(minutes, claim.ok ? "claimed" : claim.error.code);
        if (!claim.ok) continue;
        const competing = await a.run(["issue", "claim", "--id", id]);
        expect(competing.ok).toBe(false);
        await b.issue("update", { id, title, expectRevision: revision++ });
        await b.issue("comment", { id, body: title });
        await b.issue("renew", { id });
        await b.issue("release", { id });
        expect(await b.issue("show", { id })).toMatchObject({
          title,
          revision,
        });
        cached(title, revision);
        expect(await a.issue("show", { id })).toMatchObject({
          title,
          revision,
        });
        expected.push(title);
        const records = (await b.issue("comments", { id }))["records"] as {
          value: { body: string };
        }[];
        expect(records.map((r) => r.value.body)).toEqual(expected);
        expect((await a.issue("comments", { id }))["records"]).toEqual(records);
        delete env.NODE_OPTIONS;
      }
      expect(revision).toBe(5);
    }
    if (area === "expire") {
      await Bun.sleep(3200);
      const denied = await b.run(["issue", "create", "--title", "expired"]);
      console.log("expired", denied.ok ? "ok" : denied.error.code);
      expect(denied.ok).toBe(false);
      expect((await a.issue("list"))["items"]).toHaveLength(1);
    }
    if (area === "dep") {
      const help = await spawnCapture(
        "node",
        [bin, "issue", "dep", "--help", "--json"],
        { cwd: a.cwd, env: a.env, timeout: 6000 },
      );
      expect(help.status).toBe(0);
      expect(help.stdout).toContain("issue.dep");
      const target = await create(b, "target");
      await a.issue("claim", { id });
      const reply = await a.run([
        "issue",
        "dep",
        "--id",
        id,
        "--target",
        target,
        "--action",
        "add",
        "--expect-revision",
        "1",
      ]);
      console.log(
        reply.ok ? "ok" : [reply.error.code, reply.error.message],
        (await b.issue("show", { id }))["dependsOn"],
      );
    }
    if (area === "crash") {
      const accepted = ["seed"];
      for (let i = 0; i < 8; i++) {
        const title = "flight" + i;
        const inflight = b.run(["issue", "create", "--title", title]);
        await Bun.sleep(260 + i * 32);
        await stop();
        const result = await inflight;
        if (result.ok) accepted.push(title);
        await start();
        const items = (await a.issue("list"))["items"] as { title: string }[];
        const titles = items.map((x) => x.title);
        console.log(i, result.ok, titles.includes(title));
        expect(new Set(titles).size).toBe(titles.length);
        for (const t of accepted) expect(titles).toContain(t);
        await create(a, "ack" + i);
        accepted.push("ack" + i);
      }
    }
    if (area === "retry") {
      const hook = join(dir, "drop.cjs");
      writeFileSync(
        hook,
        `const http=require("node:http")
const original=http.request
http.request=function(url,opts,cb){
return original(url,opts,res=>{
if(String(url).endsWith("/command")&&res.statusCode===200){
res.resume()
res.on("end",()=>{require("node:fs").writeFileSync(process.env.HOME+"/dropped","yes");res.req.emit("error",new Error("lost"))})
}else cb(res)
})
}
require("node:module").syncBuiltinESMExports()`,
      );
      for (const keyed of [true, false]) {
        const body = keyed ? "keyed" : "plain";
        const args = [
          "issue",
          "comment",
          "--input",
          JSON.stringify({
            id,
            body,
            ...(keyed ? { intent_id: "retry1" } : {}),
          }),
        ];
        const env: NodeJS.ProcessEnv = a.env;
        env.NODE_OPTIONS = "--require=" + hook;
        const first = await a.run(args);
        delete env.NODE_OPTIONS;
        const count = async () =>
          (
            (await b.issue("comments", { id }))["records"] as {
              value: { body: string };
            }[]
          ).filter((r) => r.value.body === body).length;
        console.log(body, first.ok ? "ok" : first.error.code, await count());
        expect(first.ok).toBe(false);
        expect(await count()).toBe(1);
        await a.call(args);
        console.log("retry count", await count());
        expect(await count()).toBe(keyed ? 1 : 2);
      }
    }
    if (area === "gap") {
      await b.issue("show", { id });
      cached("seed", 1);
      await stop();
      expect((await b.run(["issue", "comments", "--id", id])).ok).toBe(false);
      await start();
      await a.issue("comment", { id, body: "while away" });
      await a.issue("claim", { id });
      await a.issue("update", { id, title: "changed", expectRevision: 1 });
      const note = await a.call([
        "memory",
        "add",
        "--input",
        JSON.stringify({ level: "project", text: "marigold" }),
      ]);

      const forgotten = await a.run([
        "memory",
        "forget",
        "--input",
        JSON.stringify({
          id: note["id"],
          approval: { by: "agent", reason: "discard fixture" },
        }),
      ]);
      console.log(
        "forget",
        forgotten.ok
          ? (forgotten.result as { status: string }).status
          : [forgotten.error.code, forgotten.error.message],
      );
      if (
        !forgotten.ok ||
        (forgotten.result as { status: string }).status !== "forgotten"
      )
        await a.call([
          "memory",
          "propose-forget",
          "--input",
          JSON.stringify({ id: note["id"], source: "shared" }),
        ]);
      await a.issue("close", { id, reason: "done", withoutReceipt: "fixture" });
      for (let i = 0; i < 8; i++) await create(a, "away" + i);
      expect(await b.issue("show", { id })).toMatchObject({
        title: "changed",
        status: "closed",
      });
      const current = await a.issue("show", { id });
      for (const verb of ["list", "comments", "show"]) {
        const input = verb === "list" ? {} : { id };
        expect(await b.issue(verb, input)).toEqual(await a.issue(verb, input));
        cached("changed", Number(current["revision"]));
      }
      const search = [
        "memory",
        "search",
        "--level",
        "project",
        "--query",
        "marigold",
      ];
      expect((await b.call(search))["hits"]).toHaveLength(1);
      expect((await b.call(search))["hits"]).toEqual(
        (await a.call(search))["hits"],
      );
      expect((await b.issue("list"))["items"]).toHaveLength(9);
    }
    if (area === "snapshot") {
      await a.issue("claim", { id });
      await a.issue("update", { id, title: "saved", expectRevision: 1 });
      expect(await b.issue("show", { id })).toMatchObject({
        title: "saved",
        revision: 2,
      });
      cached("saved", 2);
      await stop();
      const out = join(dir, "snapshot");
      await admin("backup", "--out", out);
      data[1] = join(dir, "copy");
      await admin("restore", "--from", out);
      await start();
      const rival = await b.run(["issue", "claim", "--id", id]);
      console.log("competing claim", rival.ok ? "accepted" : rival.error.code);
      expect(rival.ok).toBe(false);
      await a.issue("renew", { id });
      await a.issue("update", { id, title: "resumed", expectRevision: 2 });
      await a.issue("release", { id });
      const next = await create(b, "another");
      expect(next).not.toBe(id);
      expect(await b.issue("show", { id })).toMatchObject({
        title: "resumed",
        revision: 3,
      });
      cached("resumed", 3);
      expect(await a.issue("list")).toEqual(await b.issue("list"));
    }
    if (area === "restore") {
      await stop();
      const out = join(dir, "backup");
      await admin("backup", "--out", out);
      await start();
      const newer = await create(a, "newer");
      await a.issue("claim", { id: newer });
      await a.issue("update", {
        id: newer,
        title: "before",
        expectRevision: 1,
      });
      expect(await b.issue("show", { id: newer })).toMatchObject({
        title: "before",
      });
      await stop();
      data[1] = join(dir, "restored");
      await admin("restore", "--from", out);
      await start();
      const missing = await b.run(["issue", "show", "--id", newer]);
      console.log(
        "rollback",
        missing.ok ? missing.warnings.map((w) => w.code) : missing.error.code,
      );
      await Bun.sleep(2100);
      const authoritative = await b.run(["issue", "show", "--id", newer]);
      console.log(
        "after cache expiry",
        authoritative.ok ? "ok" : authoritative.error.code,
      );
      expect(authoritative.ok).toBe(false);
      const next = await create(b, "after");
      console.log(newer, next);
      expect(await a.issue("show", { id: next })).toMatchObject({
        title: "after",
        revision: 1,
      });
      const stale = await a.run([
        "issue",
        "update",
        "--input",
        JSON.stringify({ id: newer, title: "stale", expectRevision: 1 }),
      ]);
      console.log("old lease", stale.ok ? "accepted" : stale.error.code);
      expect(stale.ok).toBe(false);
      await a.issue("claim", { id: next });
      await a.issue("update", {
        id: next,
        title: "continued",
        expectRevision: 1,
      });
      expect(await b.issue("show", { id: next })).toMatchObject({
        title: "continued",
        revision: 2,
      });
    }
    if (area === "auth") {
      await admin(
        "device",
        "revoke",
        "--project",
        project,
        "--id",
        String(ids[1]),
      );
      const denied = await b.run(["issue", "create", "--title", "denied"]);
      console.log("revoked", denied.ok ? "ok" : denied.error.code);
      expect(denied.ok).toBe(false);
      expect((await a.issue("list"))["items"]).toHaveLength(1);
    }
    if (area === "race") {
      const all = new Set([id]);
      for (let i = 0; i < 10; i++) {
        const [x, y] = await Promise.all([
          create(a, "A" + i),
          create(b, "B" + i),
        ]);
        all.add(x);
        all.add(y);
        await Promise.all(
          [a, b].map(async (c, j) => {
            await c.issue("comment", { id, body: "body" + i + j });
            await c.call([
              "memory",
              "add",
              "--input",
              JSON.stringify({
                level: "project",
                text: "flower" + i + " " + j,
              }),
            ]);
          }),
        );
        const claims = await pair("claim", { id: x });
        const updates = await pair("update", {
          id: x,
          expectRevision: 1,
          title: "edited" + i,
        });
        const deps = await pair("dep", {
          id: x,
          target: y,
          action: "add",
          expectRevision: 2,
        });
        console.log(i, claims, updates, deps);
        expect(await b.issue("show", { id: x })).toMatchObject({
          revision: 2,
          title: "edited" + i,
          dependsOn: [],
        });
        expect(
          (
            await a.call([
              "memory",
              "search",
              "--level",
              "project",
              "--query",
              "flower" + i,
            ])
          )["hits"],
        ).toHaveLength(2);
      }
      expect(all.size).toBe(21);
      expect((await b.issue("list"))["items"]).toHaveLength(21);
      const comments = (await a.issue("comments", { id }))["records"] as {
        value: { body: string };
      }[];
      expect(new Set(comments.map((r) => r.value.body)).size).toBe(20);
      expect(comments.length).toBe(20);
    }
  } finally {
    await stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 240000);
