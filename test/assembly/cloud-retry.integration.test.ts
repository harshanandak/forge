import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { once } from "node:events";
import {
  readFileSync,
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
import { commandReply, scrubOutput } from "./command-reply.fixture.ts";
import { spawnCapture } from "../spawn-capture.ts";
import { openCloudFiles } from "../../src/assembly/cloud-profile.ts";
import { PROJECT_ID } from "./cloud-fixture.ts";
import { until } from "./remote-ssh-host.fixture.ts";
import { stopRefresher } from "./refresher-stop.fixture.ts";
import { replyCacheOriginRefresherLockPath } from "../../src/adapters/store-sqlite/reply-cache.ts";

const bin = resolve(import.meta.dirname, "../../dist/bin/forge.js");
const project = "loopback";

async function waitForReplay(stderr: Readable) {
  for await (const line of createInterface({ input: stderr })) {
    if (line === "forge-replay-ready") return;
  }
  throw new Error("Replay exited before readiness");
}

test("diagnostics alone cannot release a replay", async () => {
  await expect(
    waitForReplay(Readable.from(["already running\n"])),
  ).rejects.toThrow("Replay exited before readiness");
}, 1000);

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
      ...(blocks.includes("work") ? { mcp: { expose: ["issue"] } } : {}),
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
    const label = `${name}:${args.slice(0, 2).join(" ")}`;
    const stop = track?.start(label);
    const started = Date.now();
    try {
      const out = await spawnCapture("node", [bin, ...args], {
        cwd,
        env,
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
    deviceRoot: env.FORGE_DEVICE_ROOT,
    run,
    call,
    issue: (verb: string, input: object = {}) =>
      call(["issue", verb, "--input", JSON.stringify(input)]),
  };
}

for (const scenario of [
  "create-recovery",
  "create-proxy",
  "offline-create",
  "automatic",
  "send-race",
  "next-command",
  "offline",
  "reconnect",
  "temporary",
  "saved-output",
  "saved-send",
  "proxy",
  "damaged",
  "lost-answer",
  "legacy",
  "drop",
  "kill",
  "output",
  "pipe",
  "create",
  "concurrent",
  "distinct",
  "expired",
  "forgotten",
  "explicit",
])
  test(
    "cloud issue write delivery " + scenario,
    async () => {
      const dir = mkdtempSync(join(homedir(), "forge-sync-"));
      let host: ChildProcess | undefined;
      let refresher = "";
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
      async function stop() {
        if (!host || host.exitCode !== null || host.signalCode !== null) return;
        const exited = once(host, "close");
        host.kill("SIGKILL");
        await exited;
      }
      try {
        const h = profile(dir, "host", ["serve"], track);
        const a = profile(dir, "alpha", ["work", "cloud"], track);
        const port = await freePort();
        const origin = "http://127.0.0.1:" + port;
        refresher = replyCacheOriginRefresherLockPath(a, origin);
        const data = ["--data-dir", join(dir, "data")];
        const admin = (...args: string[]) =>
          h.call(["serve", ...args, ...data]);
        await admin("init");
        await admin("register", "--project", project);
        async function start() {
          const stopStart = track.start("host:serve start");
          hostOutput = "";
          host = spawn(
            "node",
            [bin, "serve", "start", ...data, "--port", String(port)],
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
        const automatic = ["automatic", "send-race", "next-command"].includes(
          scenario,
        );
        const offline = automatic || scenario === "offline";
        const enable = (deviceRoot: string) =>
          openCloudFiles({ deviceRoot }).write(
            "settings.json",
            JSON.stringify({ offlineEdits: "on" }),
          );
        const devices =
          scenario === "offline-create"
            ? [a, profile(dir, "beta", ["work", "cloud"])]
            : [a];
        if (offline || scenario === "offline-create")
          for (const device of devices) enable(device.deviceRoot);
        async function connect(c: typeof a) {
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
            [
              "remote",
              "connect",
              origin,
              "--token-stdin",
              "--project",
              project,
            ],
            minted["token"],
          );
        }
        for (const c of devices) await connect(c);
        const create = async (c: typeof a, title: string) =>
          String((await c.issue("create", { title, kind: "task" }))["id"]);
        const id = scenario === "create" ? "" : await create(a, "seed");
        const args = (verb: string, input: object) => [
          "issue",
          verb,
          "--input",
          JSON.stringify(input),
        ];
        const fault = async (argv: string[], mode: string) => {
          const stopFault = track.start(`fault:${mode}`);
          const script = `
        import {Readable} from "node:stream";
        import {ClientRequest} from "node:http";
        const emit=ClientRequest.prototype.emit;
        ClientRequest.prototype.emit=function(event,...args){
          if(event==="response" && this.path.endsWith("/command")){
            if ("${mode}"==="temporary") args[0]=Object.assign(Readable.from([Buffer.from(JSON.stringify({ok:false,error:{code:"UNAVAILABLE"}}))]),{statusCode:503,headers:{}});
            if ("${mode}"==="drop") {args[0].destroy();emit.call(this,"error",Error("lost"));return true;}
            if ("${mode}"==="kill") process.kill(process.pid,"SIGKILL");
          }
          return emit.call(this,event,...args);
        };
        if ("${mode}" === "output") process.stdout.write = () => process.kill(process.pid,"SIGKILL");
      `;
          const launch = [
            "--import",
            "data:text/javascript," + encodeURIComponent(script),
            bin,
            ...argv,
          ];
          if (mode === "pipe") {
            const child = spawn("node", launch, {
              cwd: a.cwd,
              env: a.env,
              windowsHide: true,
            });
            child.stdin.end();
            child.stderr.resume();
            child.stdout.destroy();
            await once(child, "close");
            stopFault();
            expect(child.exitCode).not.toBe(0);
            return;
          }
          const out = await spawnCapture("node", launch, {
            cwd: a.cwd,
            env: a.env,
          });
          stopFault();
          expect(out.error).toBeNull();
          if (mode === "temporary") {
            expect(out.stdout).toContain("It may have arrived");
            expect(JSON.parse(out.stdout)).toMatchObject({
              ok: false,
              error: {
                observed: { state: "attempting" },
              },
            });
          } else if (mode === "drop") {
            expect(out.status).not.toBe(0);
            expect(JSON.parse(out.stdout)).toMatchObject({
              ok: false,
              error: { code: "UNAVAILABLE" },
            });
          } else if (process.platform === "win32") {
            expect(out.status).toBeGreaterThan(0);
            expect(out.stdout).toBe("");
          } else expect(out.signal).toBe("SIGKILL");
        };

        if (scenario === "offline-create") {
          const edits = (c: typeof a, send = false) =>
            c.call(["remote", "edits", ...(send ? ["--send"] : []), "--json"]);
          const list = args("list", {});
          const createArgs = (title: string, extra = {}) =>
            args("create", { title, kind: "task", ...extra });
          await fault(createArgs("lost creation"), "drop");
          expect((await edits(a, true)).entries).toMatchObject([
            { state: "sent" },
          ]);
          expect((await a.issue("list")).items).toHaveLength(2);
          await stop();
          for (const c of devices) {
            const ref = c === a ? "Q3" : "Q1";
            const title = c.env.FORGE_DEVICE_ID;
            expect(
              await c.run(createArgs(title, { parent: id })),
            ).toMatchObject({
              ok: false,
              error: { observed: { ref, state: "waiting" } },
            });
            expect(await c.run(list)).toMatchObject({
              local: [{ message: "not created yet (" + ref + "): " + title }],
            });
            for (const verb of ["show", "comment"])
              expect(
                await c.run(
                  args(verb, {
                    id: ref,
                    ...(verb === "comment" ? { body: "later" } : {}),
                  }),
                ),
              ).toMatchObject({
                ok: false,
                error: {
                  message:
                    ref + " is not at Home yet. Run `forge remote edits`.",
                },
              });
            expect((await edits(c)).entries).toHaveLength(c === a ? 2 : 1);
          }
          await a.run(
            createArgs("bad link", {
              dependsOn: [id.replace(/\d+$/, "99999")],
            }),
          );
          await start();
          const ids = new Set<string>();
          for (const c of devices) {
            const ref = c === a ? "Q3" : "Q1";
            await edits(c, true);
            const rows = (await edits(c)).entries as {
              ref: string;
              permanentId: string;
              reason?: string;
            }[];
            const permanent = rows.find((r) => r.ref === ref)!.permanentId;
            expect(permanent).toMatch(/-\d+$/);
            ids.add(permanent);
            const notice = ref + " created " + permanent + ".";
            expect(JSON.stringify(await c.run(list))).toContain(notice);
            expect(JSON.stringify(await c.run(list))).not.toContain(notice);
            if (c === a) {
              expect(rows.at(-1)).toMatchObject({ state: "blocked" });
              expect(rows.at(-1)?.reason).toContain("not found");
            }
          }
          expect(ids.size).toBe(2);
          expect((await a.issue("list")).items).toHaveLength(4);
          const settings = join(a.deviceRoot, "cloud", "settings.json");
          const invalid = createArgs("missing parent", {
            parent: id.replace(/\d+$/, "99999"),
          });
          rmSync(settings);
          const baseline = await a.run(invalid);
          expect(baseline.ok).toBe(false);
          openCloudFiles({ deviceRoot: a.deviceRoot }).write(
            "settings.json",
            JSON.stringify({ offlineEdits: "off" }),
          );
          expect(await a.run(invalid)).toEqual(baseline);
          await stop();
          const before = (await edits(a)).entries;
          for (const mode of ["off", "default"]) {
            if (mode === "default") rmSync(settings);
            expect((await a.run(createArgs(mode))).ok).toBe(false);
            expect((await edits(a)).entries).toEqual(before);
          }
          return;
        }
        const comments = async () =>
          (await a.issue("comments", { id }))["records"] as {
            value: { body: string };
          }[];
        if (
          [
            "create-recovery",
            "create-proxy",
            "automatic",
            "send-race",
            "next-command",
            "offline",
            "lost-answer",
            "legacy",
            "reconnect",
            "temporary",
            "saved-output",
            "saved-send",
            "proxy",
            "damaged",
          ].includes(scenario)
        ) {
          const cloud = join(a.deviceRoot, "cloud");
          const creation = scenario.startsWith("create-");
          const argv = creation
            ? args("create", { title: scenario, kind: "task" })
            : args("comment", { id, body: scenario });
          if (scenario === "legacy") await fault(argv, "drop");
          enable(a.deviceRoot);
          const edits = (send = false) =>
            a.call(["remote", "edits", ...(send ? ["--send"] : []), "--json"]);
          if (scenario === "reconnect") {
            await fault(argv, "drop");
            const saved = (await edits()).entries;
            expect(saved).toMatchObject([{ ref: "Q1", state: "attempting" }]);
            openCloudFiles({ deviceRoot: a.deviceRoot }).write(
              "settings.json",
              JSON.stringify({ offlineEdits: "off" }),
            );
            expect(await a.run(argv)).toMatchObject({
              ok: false,
              error: { retry: "reconcile_first" },
            });
            expect(await comments()).toHaveLength(1);
            enable(a.deviceRoot);
            await connect(a);
            const retry = await a.run(argv);
            expect(retry.ok ? "" : retry.error.message).toContain("Q1");
            expect(retry).toMatchObject({
              ok: false,
              error: {
                retry: "reconcile_first",
              },
            });
            expect((await edits()).entries).toEqual(saved);
            expect(await comments()).toHaveLength(1);
            return;
          }
          if (scenario === "create-recovery") {
            await fault(argv, "temporary");
            const saved = (await edits()).entries;
            expect(saved).toMatchObject([{ state: "attempting" }]);
            openCloudFiles({ deviceRoot: a.deviceRoot }).write(
              "settings.json",
              JSON.stringify({ offlineEdits: "off" }),
            );
            expect(await a.run(argv)).toMatchObject({
              ok: false,
              error: { retry: "reconcile_first" },
            });
            enable(a.deviceRoot);
            await fault(argv, "output");
            expect((await edits()).entries).toEqual(saved);
            expect(await a.run(argv)).toMatchObject({
              ok: true,
              warnings: [{ code: "WRITE_RECOVERED" }],
            });
            expect((await edits()).entries).toEqual([]);
            expect((await a.issue("list")).items).toHaveLength(2);
            return;
          }
          if (scenario === "temporary") {
            await fault(argv, "temporary");
            expect((await edits()).entries).toMatchObject([
              { state: "attempting" },
            ]);
            expect((await edits(true)).entries).toMatchObject([
              { state: "sent" },
            ]);
            expect(await comments()).toHaveLength(1);
            return;
          }
          if (scenario.startsWith("saved-")) {
            await fault(argv, "output");
            expect(await comments()).toHaveLength(1);
            if (scenario === "saved-send") {
              expect((await edits(true)).entries).toMatchObject([
                { state: "sent" },
              ]);
            } else {
              expect(await a.run(argv)).toMatchObject({
                ok: true,
                warnings: [{ code: "WRITE_RECOVERED" }],
              });
              expect((await edits()).entries).toEqual([]);
            }
            expect(await comments()).toHaveLength(1);
            for (const intent_id of ["copy-a", "copy-b"])
              await a.issue("comment", { id, body: scenario, intent_id });
            expect(await comments()).toHaveLength(3);
            return;
          }
          if (scenario.endsWith("proxy") || scenario === "damaged") {
            await a.issue("comment", { id, body: "seed" });
            await stop();
            if (scenario === "damaged") {
              const name = readdirSync(cloud).find((n) =>
                n.startsWith("guard-"),
              );
              if (!name) throw new Error("Missing guard");
              writeFileSync(join(cloud, name), "{");
              expect(await a.run(argv)).toMatchObject({
                ok: false,
                error: { code: "UNAVAILABLE" },
              });
              expect((await edits()).entries).toEqual([]);
              return;
            }
            let status = 502;
            const proxy = createServer((_, res) =>
              res.writeHead(status).end("away"),
            );
            proxy.listen(port, "127.0.0.1");
            await once(proxy, "listening");
            try {
              for (status of [502, 503, 504]) {
                expect(await a.run(argv)).toMatchObject({
                  ok: false,
                  error: { observed: { state: "waiting" } },
                });
                expect((await edits()).entries).toHaveLength(1);
              }
              status = 401;
              expect(
                (await a.run(args("comment", { id, body: "denied" }))).ok,
              ).toBe(false);
              expect((await edits()).entries).toHaveLength(1);
            } finally {
              proxy.close();
            }
            await start();
            expect(await a.run(argv)).toMatchObject({
              ok: true,
              warnings: [{ code: "WRITE_RECOVERED" }],
            });
            if (creation) expect((await a.issue("list")).items).toHaveLength(2);
            else expect(await comments()).toHaveLength(2);
            return;
          }
          if (scenario === "legacy") {
            expect(
              (await a.run(argv)).warnings.some(
                (w) => w.code === "WRITE_RECOVERED",
              ),
            ).toBe(true);
            expect((await edits()).entries).toEqual([]);
          } else {
            if (scenario === "next-command") {
              a.env.FORGE_CLOUD_REPLY_REFRESH_DISABLE = "0";
              await a.issue("comment", { id, body: "online" });
              a.env.FORGE_CLOUD_REPLY_REFRESH_DISABLE = "1";
              expect(
                readdirSync(a.deviceRoot).filter((name) =>
                  name.startsWith("command-wake-"),
                ),
              ).toEqual([]);
            }
            if (!offline) {
              await a.issue("comment", { id, body: "online" });
              const signedOut = profile(dir, "signed-out", ["work", "cloud"]);
              enable(signedOut.deviceRoot);
              writeFileSync(
                join(signedOut.cwd, ".forge", "local.json"),
                readFileSync(join(a.cwd, ".forge", "local.json")),
              );
              expect(await signedOut.run(argv)).toMatchObject({
                ok: false,
                error: { code: "AUTH_REQUIRED" },
              });
              expect(
                (await signedOut.call(["remote", "edits", "--json"])).entries,
              ).toEqual([]);
            }
            expect(
              (
                await a.run(
                  args("comment", { id: "missing-999", body: "missing" }),
                )
              ).ok,
            ).toBe(false);
            expect(
              (
                await a.run(
                  ["issue", "comment", "--input", "-"],
                  JSON.stringify({ id, body: "x".repeat(65537) }),
                )
              ).ok,
            ).toBe(false);
            expect((await edits()).entries).toEqual([]);
            if (offline) {
              await comments();
              await stop();
              expect(
                (
                  await a.run(
                    args("checkpoint", {
                      id,
                      step: "green",
                      branch: "topic",
                      worktree: "here",
                      next: "continue",
                    }),
                  )
                ).ok,
              ).toBe(false);
              if (automatic && scenario !== "next-command")
                a.env.FORGE_CLOUD_REPLY_REFRESH_DISABLE = "0";
              const saved = await a.run(argv);
              if (automatic && scenario !== "next-command" && !saved.ok)
                expect(saved.error.message).toMatch(
                  /^Saved on this device as Q\d+\. Forge will send it when Home is reachable\.$/,
                );
              expect(saved).toMatchObject({
                ok: false,
                status: "INCOMPLETE",
                error: {
                  code: "UNAVAILABLE",
                  retry: "reconcile_first",
                  observed: { state: "waiting" },
                },
              });
              if (automatic) {
                await Bun.sleep(650);
                a.env.FORGE_CLOUD_REPLY_REFRESH_DISABLE = "1";
              }
              expect(await a.run(args("comments", { id }))).toMatchObject({
                ok: false,
                status: "INCOMPLETE",
                result: {
                  records:
                    scenario === "next-command"
                      ? [{ value: { body: "online" } }]
                      : [],
                },
                local: [
                  {
                    id,
                    body: scenario,
                  },
                ],
              });
              expect(await a.run(args("show", { id }))).toMatchObject({
                ok: false,
                status: "INCOMPLETE",
                error: { code: "UNAVAILABLE" },
              });
              await start();
            } else await fault(argv, "drop");
            if (automatic) {
              if (scenario === "next-command") {
                const { restore } =
                  await import("../../src/assembly/command-wake.ts");
                await restore(a.deviceRoot);
                for (const name of readdirSync(a.deviceRoot))
                  if (name.startsWith("command-pending-"))
                    rmSync(join(a.deviceRoot, name), { recursive: true });
                a.env.FORGE_CLOUD_REPLY_REFRESH_DISABLE = "0";
                await a.issue("comments", { id });
                a.env.FORGE_CLOUD_REPLY_REFRESH_DISABLE = "1";
              }
              if (scenario === "send-race")
                await Promise.all([edits(true), edits(true)]);
              await until(
                "detached comment delivery",
                async () =>
                  ((await edits()).entries as { state: string }[])[0]?.state ===
                  "sent",
              );
            } else
              expect((await edits()).entries).toMatchObject([
                { state: scenario === "offline" ? "waiting" : "attempting" },
              ]);
            expect(
              JSON.parse(
                readdirSync(cloud).includes("pending-writes.json")
                  ? readFileSync(join(cloud, "pending-writes.json"), "utf8")
                  : "[]",
              ),
            ).toEqual([]);
            for (let i = 0; i < 2; i++)
              expect((await edits(true)).entries).toMatchObject([
                { state: "sent" },
              ]);
          }
          expect(
            (await comments()).filter((c) => c.value.body === scenario),
          ).toHaveLength(1);
          return;
        }
        if (["drop", "kill", "output", "pipe"].includes(scenario)) {
          const mode = scenario;
          const argv = args("comment", { id, body: mode });
          await fault(argv, mode);
          expect(
            (await comments()).filter((c) => c.value.body === mode),
          ).toHaveLength(1);
          const recovered = await a.run(argv);
          expect(
            (await comments()).filter((c) => c.value.body === mode),
          ).toHaveLength(1);
          const warning = recovered.warnings.find(
            (w) => w.code === "WRITE_RECOVERED",
          );
          expect(warning?.message).toContain("--input");
          expect(warning?.message).toContain("No new write");
          expect(warning?.message).toContain("intent_id");
          await a.call(argv);
          expect(
            (await comments()).filter((c) => c.value.body === mode),
          ).toHaveLength(2);
        } else if (scenario === "create") {
          const original = args("create", {
            title: "lost title",
            kind: "task",
          });
          await fault(original, "drop");
          const changed = await create(a, "changed title");
          const recovered = await a.run(original);
          expect(recovered.ok && recovered.result).toMatchObject({
            id: project + "-1",
          });
          expect(recovered.warnings.map((w) => w.code)).toContain(
            "WRITE_RECOVERED",
          );
          expect(changed).toBe(project + "-2");
          expect(await create(a, "lost title")).toBe(project + "-3");
        } else if (scenario === "concurrent" || scenario === "distinct") {
          const argv = args("comment", { id, body: "same" });
          await fault(argv, "drop");
          if (scenario === "distinct") {
            await a.issue("comment", { id, body: "different" });
            const other = await create(a, "other");
            await a.issue("comment", { id: other, body: "same" });
            await a.call(argv);
            expect((await comments()).map((c) => c.value.body)).toEqual([
              "same",
              "different",
            ]);
            expect(
              (await a.issue("comments", { id: other }))["records"],
            ).toHaveLength(1);
            return;
          }
          const script = `
        import {ClientRequest} from "node:http";
        const emit=ClientRequest.prototype.emit;
        ClientRequest.prototype.emit=function(event,...args){
          if(event==="response" && this.path.endsWith("/command")){
            process.stderr.write("\\nforge-replay-ready\\n");
            process.stdin.once("data",()=>{process.stdin.destroy();emit.call(this,event,...args)});
            return true;
          }
          return emit.call(this,event,...args);
        };
      `;
          const children = [0, 1].map(() =>
            spawn(
              "node",
              [
                "--import",
                "data:text/javascript," + encodeURIComponent(script),
                bin,
                ...argv,
              ],
              { cwd: a.cwd, env: a.env, windowsHide: true },
            ),
          );
          const replies = children.map(async (child) => {
            const text = new Response(
              Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
            ).text();
            await once(child, "close");
            expect(child.exitCode).toBe(0);
            return JSON.parse(await text) as ResultEnvelope;
          });
          await Promise.all(
            children.map((child, i) =>
              Promise.race([
                waitForReplay(child.stderr),
                replies[i]!.then(() => {
                  throw new Error("Replay exited before readiness");
                }),
              ]),
            ),
          );
          for (const child of children) child.stdin.end("go");
          const [first, second] = await Promise.all(replies);
          expect(first).toEqual(second);
          expect((await comments()).map((c) => c.value.body)).toEqual(["same"]);
        } else if (scenario === "explicit") {
          const keyed = args("comment", {
            id,
            body: "explicit",
            intent_id: "test-1",
          });
          expect(await a.call(keyed)).toEqual(await a.call(keyed));
        } else {
          const stale = args("comment", { id, body: "stale" });
          await fault(stale, "drop");
          const file = readdirSync(a.deviceRoot, {
            recursive: true,
            encoding: "utf8",
          }).find((p) => p.endsWith("pending-writes.json"))!;
          expect(file).toBeDefined();
          const path = join(a.deviceRoot, file);
          const raw = readFileSync(path, "utf8");
          expect(raw).not.toContain("stale");
          writeFileSync(
            path,
            scenario === "forgotten"
              ? raw.replace(
                  /"requestId":"[^"]+"/,
                  '"requestId":"00000000-0000-4000-8000-000000000001"',
                )
              : raw.replace(/"expires":\d+/g, '"expires":1'),
          );
          if (scenario === "expired") {
            const rows = JSON.parse(readFileSync(path, "utf8")) as {
              created: number;
              key: string;
              retainUnknown: boolean;
            }[];
            const created = rows[0]!.created + 1;
            for (let i = 1; i < 128; i++)
              rows.push({
                ...rows[0]!,
                created,
                key: String(i),
                retainUnknown: false,
              });
            writeFileSync(path, JSON.stringify(rows));
            await a.issue("comment", { id, body: "distinct" });
          }
          const expired = await a.run(stale);
          expect(expired).toMatchObject({ error: { code: "INPUT_CONFLICT" } });
          expect(!expired.ok && expired.error.message).toContain("unknown");
          const [again, records] = await Promise.all([
            a.run(stale),
            comments(),
          ]);
          expect(again.ok).toBe(false);
          expect(records.filter((c) => c.value.body === "stale")).toHaveLength(
            1,
          );
        }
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
            `cloud-retry ${scenario} diagnostic: active=[${running.join(", ")}] trace=[${trace.join(", ")}] host=(exit ${host?.exitCode}, signal ${host?.signalCode}) output=${scrubOutput(hostOutput, dir)}\n`,
          );
        }
        try {
          if (refresher) await stopRefresher(refresher);
        } finally {
          await stop();
          rmSync(dir, { recursive: true, force: true });
        }
      }
    },
    scenario === "offline-create" ? 90000 : 30000,
  );

function readPending(deviceRoot: string): string {
  const pendingFile = readdirSync(deviceRoot, {
    recursive: true,
    encoding: "utf8",
  }).find((p) => p.endsWith("pending-writes.json"));
  expect(pendingFile).toBeDefined();
  return readFileSync(join(deviceRoot, pendingFile!), "utf8");
}

async function withLoopbackHost(
  run: (
    a: ReturnType<typeof profile>,
    origin: string,
    useOrigin: (url: string) => Promise<void>,
  ) => Promise<void>,
): Promise<void> {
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
    const a = profile(dir, "alpha", ["work", "cloud"]);
    const port = await freePort();
    const origin = "http://127.0.0.1:" + port;
    const data = ["--data-dir", join(dir, "data")];
    const admin = (...args: string[]) => h.call(["serve", ...args, ...data]);
    await admin("init");
    await admin("register", "--project", project);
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
    const minted = await admin(
      "device",
      "mint",
      "--project",
      project,
      "--device",
      a.env.FORGE_DEVICE_ID,
      "--session",
      a.env.FORGE_SESSION,
      "--ttl-ms",
      "7200000",
    );
    if (typeof minted["token"] !== "string")
      throw new Error("Missing device credential");
    const token = minted["token"];
    const useOrigin = async (url: string) => {
      await a.call(
        ["remote", "connect", url, "--token-stdin", "--project", project],
        token,
      );
    };
    await run(a, origin, useOrigin);
  } finally {
    await stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const refused of [
  {
    code: "STORAGE_LIMIT_EXCEEDED",
    message: "Project storage limit exceeded",
    retry: "never",
  },
  {
    code: "QUOTA_EXHAUSTED",
    message: "Durable Object daily quota exhausted; retry after 00:00 UTC",
    retry: "safe",
  },
] as const)
  test(`a refused cloud issue create (${refused.code}) followed by the same command does not replay the old refusal`, async () => {
    let refuse = true;
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let overlap = false;
    const lost = refused.code === "STORAGE_LIMIT_EXCEEDED";
    const seen: { requestId?: string; replayOnly?: boolean }[] = [];
    let backendOrigin = "";
    const proxy = createServer((req, res) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const body = Buffer.concat(chunks);
        let drop = false;
        const isCommand =
          req.method === "POST" && req.url?.endsWith("/command");
        if (isCommand) {
          const parsed = JSON.parse(body.toString("utf8")) as {
            op?: string;
            requestId?: string;
            replayOnly?: boolean;
          };
          if (parsed.op === "issue.create") {
            seen.push({
              ...(parsed.requestId === undefined
                ? {}
                : { requestId: parsed.requestId }),
              ...(parsed.replayOnly === undefined
                ? {}
                : { replayOnly: parsed.replayOnly }),
            });
            if (overlap && !parsed.replayOnly) {
              overlap = false;
              started.resolve();
              await release.promise;
              drop = lost;
              refuse = !lost;
            }
            if (refuse) {
              refuse = false;
              const payload = JSON.stringify({
                ok: false,
                status: "FAIL",
                warnings: [],
                error: refused,
              });
              res.writeHead(503, {
                "content-type": "application/json",
                "content-length": String(Buffer.byteLength(payload)),
              });
              res.end(payload);
              return;
            }
          }
        }
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === "string" && k !== "host" && k !== "content-length")
            headers[k] = v;
        }
        if (body.length > 0) headers["content-length"] = String(body.length);
        const upstream = await fetch(backendOrigin + (req.url ?? "/"), {
          method: req.method ?? "GET",
          headers,
          ...(body.length > 0 ? { body } : {}),
        });
        const reply = Buffer.from(await upstream.arrayBuffer());
        if (drop) {
          res.destroy();
          return;
        }
        res.writeHead(upstream.status, {
          "content-type":
            upstream.headers.get("content-type") ?? "application/json",
          "content-length": String(reply.length),
        });
        res.end(reply);
      })().catch((error: unknown) => {
        if (!res.headersSent) res.writeHead(500);
        res.end(String(error));
      });
    });
    try {
      await new Promise<void>((resolve) =>
        proxy.listen(0, "127.0.0.1", resolve),
      );
      const proxyOrigin =
        "http://127.0.0.1:" + (proxy.address() as AddressInfo).port;
      await withLoopbackHost(async (a, origin, useOrigin) => {
        backendOrigin = origin;
        await useOrigin(proxyOrigin);
        const argv = [
          "issue",
          "create",
          "--input",
          JSON.stringify({
            title: "retry after " + refused.code,
            kind: "task",
          }),
        ];
        const first = await a.run(argv);
        expect(first).toMatchObject({
          ok: false,
          error: { code: refused.code },
        });
        expect(readPending(a.deviceRoot)).toBe("[]");
        const second = await a.run(argv);
        expect(second).toMatchObject({
          ok: true,
          result: {
            id: project + "-1",
            title: "retry after " + refused.code,
          },
        });
        expect(second.warnings.map((w) => w.code)).not.toContain(
          "WRITE_RECOVERED",
        );
        expect(seen).toHaveLength(2);
        expect(seen[0]!.requestId).toBeDefined();
        expect(seen[1]!.requestId).not.toBe(seen[0]!.requestId);
        expect(seen[1]!.replayOnly).toBeUndefined();
        const list = await a.issue("list");
        expect(list["items"] as unknown[]).toHaveLength(1);
        overlap = true;
        const overlapping = [
          "issue",
          "create",
          "--input",
          JSON.stringify({ title: "overlap", kind: "task" }),
        ];
        const original = a.run(overlapping);
        await started.promise;
        try {
          const replay = await a.run(overlapping);
          expect(replay).toMatchObject({
            ok: false,
            error: { code: "INPUT_CONFLICT" },
          });
          expect(seen[3]).toMatchObject({
            requestId: seen[2]!.requestId,
            replayOnly: true,
          });
        } finally {
          release.resolve();
        }
        const outcome = await original;
        expect(outcome.ok).toBe(false);
        if (lost)
          expect(readPending(a.deviceRoot)).toContain(seen[2]!.requestId!);
        else {
          expect(outcome).toMatchObject({ error: { code: "QUOTA_EXHAUSTED" } });
          expect(readPending(a.deviceRoot)).toBe("[]");
        }
        await a.call(overlapping);
        expect(seen[4]!.replayOnly).toBe(lost ? true : undefined);
        expect((await a.issue("list"))["items"]).toHaveLength(2);
        const before = seen.length;
        const file = readdirSync(a.deviceRoot, {
          recursive: true,
          encoding: "utf8",
        }).find((p) => p.endsWith("pending-writes.json"))!;
        const path = join(a.deviceRoot, file);
        const full = refused.code === "QUOTA_EXHAUSTED";
        if (full)
          writeFileSync(
            path,
            JSON.stringify(
              Array.from({ length: 128 }, (_, i) => ({
                key: String(i),
                retainUnknown: true,
              })),
            ),
          );
        else {
          rmSync(path);
          mkdirSync(path);
        }
        const input = { title: full ? "full" : "unreadable", kind: "task" };
        const blocked = await a.run([
          "issue",
          "create",
          "--input",
          JSON.stringify(input),
        ]);
        expect(seen).toHaveLength(before);
        expect(blocked).toMatchObject({
          ok: false,
          error: { code: "UNAVAILABLE", retry: "never" },
        });
        expect(!blocked.ok && blocked.error.message).toContain(
          "Nothing was sent",
        );
        await a.issue("create", { ...input, intent_id: "deliberate" });
        expect(seen).toHaveLength(before + 1);
      });
    } finally {
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  }, 30000);

test("a cloud issue comment on a missing issue returns NOT_FOUND twice and clears pending", async () => {
  await withLoopbackHost(async (a, origin, useOrigin) => {
    await useOrigin(origin);
    await a.issue("create", { title: "seed", kind: "task" });
    const argv = [
      "issue",
      "comment",
      "--input",
      JSON.stringify({ id: project + "-999", body: "missing" }),
    ];
    for (let attempt = 0; attempt < 2; attempt++) {
      const reply = await a.run(argv);
      expect(reply).toMatchObject({
        ok: false,
        error: { code: "NOT_FOUND" },
      });
      expect(!reply.ok && reply.error.message).not.toContain("unknown");
      expect(readPending(a.deviceRoot)).toBe("[]");
    }
  });
}, 30000);

for (const mode of ["CLI", "MCP"])
  test(
    `${mode} warns only on stderr when cleanup fails after a successful reply`,
    () =>
      withLoopbackHost(async (a, origin, connect) => {
        await connect(origin);
        const script = `
        import {readdirSync, renameSync, mkdirSync} from "node:fs";
        import {join} from "node:path";
        const root = process.env.FORGE_DEVICE_ROOT;
        const write = process.stdout.write;
        process.stdout.write = function(chunk, ...rest) {
          if (Buffer.from(chunk).toString().includes('"ok":true')) {
            const file = readdirSync(root, {recursive:true}).find(p => p.endsWith("pending-writes.json"));
            if (file) {
              const path = join(root, file);
              renameSync(path, path + ".saved");
              mkdirSync(path);
            }
          }
          return write.call(this, chunk, ...rest);
        };
      `;
        const input = { title: "cleanup", kind: "task" };
        const messages = [
          {
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-11-25",
              capabilities: {},
              clientInfo: { name: "cleanup", version: "1" },
            },
          },
          { method: "notifications/initialized" },
          {
            id: 2,
            method: "tools/call",
            params: { name: "issue_create", arguments: input },
          },
        ];
        const mcp = mode === "MCP";
        const child = spawn(
          "node",
          [
            "--import",
            "data:text/javascript," + encodeURIComponent(script),
            bin,
            ...(mcp
              ? ["--mcp"]
              : ["issue", "create", "--input", JSON.stringify(input)]),
          ],
          { cwd: a.cwd, env: a.env, timeout: 20000 },
        );
        const closed = once(child, "close");
        const out = { stdout: "", stderr: "" };
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
          out.stderr += chunk;
        });
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
          out.stdout += chunk;
          if (mcp && out.stdout.split("\n").length >= 3) child.stdin.end();
        });
        if (mcp)
          child.stdin.write(
            messages
              .map((m) => JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n")
              .join(""),
          );
        else child.stdin.end();
        await closed;
        expect(child.exitCode).toBe(0);
        const replies = out.stdout
          .trim()
          .split("\n")
          .map(
            (line) =>
              JSON.parse(line) as {
                id?: number;
                result?: { structuredContent: ResultEnvelope };
              },
          );
        expect(replies).toHaveLength(mcp ? 2 : 1);
        expect(
          mcp
            ? replies.find((r) => r.id === 2)?.result?.structuredContent
            : replies[0],
        ).toMatchObject({ ok: true, op: "issue.create" });
        expect(out.stdout).not.toContain("WRITE_RECOVERY_OFF");
        expect(out.stderr.trim().split("\n")).toHaveLength(1);
        expect(out.stderr).toContain("WRITE_RECOVERY_OFF");
        expect(out.stderr).toContain("write succeeded");
        expect(out.stderr).toContain("recovery record");
        expect(out.stderr).toContain("intent_id");
      }),
    30000,
  );

test(
  "MCP confirms an issue create in the client root when started outside a project",
  () =>
    withLoopbackHost(async (a, origin, connect) => {
      await connect(origin);
      const child = spawn("node", [bin, "--mcp"], {
        cwd: a.env.HOME,
        env: a.env,
        timeout: 20000,
      });
      const closed = once(child, "close");
      child.stderr.resume();
      const lines = createInterface({ input: child.stdout })[
        Symbol.asyncIterator
      ]();
      const send = (frame: object) =>
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
      const next = async () => {
        const line = await lines.next();
        if (line.done) throw new Error("MCP closed before answering");
        return JSON.parse(line.value) as { id: number; method?: string };
      };
      try {
        send({
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: { roots: { listChanged: true } },
            clientInfo: { name: "confirmation", version: "1" },
          },
        });
        expect(await next()).toMatchObject({ id: 1 });
        send({ method: "notifications/initialized" });
        const roots = await next();
        expect(roots.method).toBe("roots/list");
        send({
          id: roots.id,
          result: { roots: [{ uri: pathToFileURL(a.cwd).href }] },
        });
        send({
          id: 2,
          method: "tools/call",
          params: {
            name: "issue_create",
            arguments: { title: "client root", kind: "task" },
          },
        });
        expect(await next()).toMatchObject({
          id: 2,
          result: { structuredContent: { ok: true, op: "issue.create" } },
        });
      } finally {
        child.stdin.end();
        await closed;
      }
      expect(child.exitCode).toBe(0);
      expect(readPending(a.deviceRoot)).toBe("[]");
    }),
  30000,
);
