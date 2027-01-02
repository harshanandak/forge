import { expect } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import type { ResultEnvelope } from "../../src/generated/types.ts";
import { freePort } from "../serve/support.ts";
import { spawnCapture } from "../spawn-capture.ts";
import { killOwned, processStartTime } from "../tools/owned-process.ts";
import { PROJECT_ID } from "./cloud-fixture.ts";

const forgeBin = resolve(import.meta.dirname, "../../dist/bin/forge.js");
const PROJECT = "loopback";
const DEVICE = "ssh-laptop";
const COMMAND_TIMEOUT_MS = 60_000;

function tool(name: string): string {
  const path = Bun.which(name, {
    PATH: `${process.env["PATH"] ?? ""}:/usr/sbin:/usr/local/sbin`,
  });
  if (path === null)
    throw new Error(`${name} is missing; this test needs OpenSSH installed`);
  return path;
}

export async function until(
  what: string,
  done: () => boolean | Promise<boolean>,
  timeoutMs = 20_000,
): Promise<void> {
  const started = Date.now();
  const deadline = started + timeoutMs;
  while (!(await done())) {
    if (Date.now() >= deadline)
      throw new Error(
        `Timed out waiting: ${what} after ${Date.now() - started}ms`,
      );
    await Bun.sleep(50);
  }
}

interface LiveProcess {
  readonly parent: number;
  readonly started: string | undefined;
}

function liveProcesses(): Map<number, LiveProcess> {
  const live = new Map<number, LiveProcess>();
  for (const name of readdirSync("/proc").filter((n) => /^\d+$/.test(n)))
    try {
      const started = processStartTime(Number(name));
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      const [state, parent] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (state !== "Z")
        live.set(Number(name), { parent: Number(parent), started });
    } catch {
      continue;
    }
  return live;
}

function mentions(pid: number, text: string): boolean {
  return ["cmdline", "environ"].some((part) => {
    try {
      return readFileSync(`/proc/${pid}/${part}`, "utf8").includes(text);
    } catch {
      return false;
    }
  });
}

interface ClientOptions {
  readonly identity?: string;
  readonly home?: string;
  readonly trustsHost?: boolean;
  readonly authorised?: boolean;
}

export const HOST_PREFIX = "forge real ssh-";
const hosts = new Set<Host>();

export function openHost(prefix: string): Host {
  const host = new Host(mkdtempSync(join(realpathSync(tmpdir()), prefix)));
  hosts.add(host);
  return host;
}

export async function closeHosts(): Promise<void> {
  const opened = [...hosts];
  hosts.clear();
  await Promise.all(opened.map((host) => host.close()));
}

export async function withHost(
  run: (host: Host) => Promise<void>,
): Promise<void> {
  const host = openHost(HOST_PREFIX);
  await host.start();
  await run(host);
  await host.stop();
  expect(host.left()).toEqual([]);
}

class Host {
  readonly dir: string;
  readonly owned = new Map<number, string>();
  private readonly unread = new Set<number>();
  private closed = false;
  servePort = 0;
  sshPort = 0;
  sshd: ChildProcess | undefined;
  serve: ChildProcess | undefined;

  constructor(dir: string) {
    this.dir = dir;
  }

  private refuseAfterClose(): void {
    if (this.closed) throw new Error("This test host is already closed");
  }

  private file(name: string, text: string, mode = 0o600): string {
    this.refuseAfterClose();
    const path = join(this.dir, name);
    writeFileSync(path, text, { mode });
    return path;
  }

  private checkout(name: string, blocks: readonly string[], identity: string) {
    this.refuseAfterClose();
    const root = join(this.dir, name);
    mkdirSync(join(root, ".forge"), { recursive: true });
    this.file(
      join(name, ".forge", "config.yaml"),
      JSON.stringify({
        schemaVersion: "forge.config/1",
        blocks: Object.fromEntries(
          blocks.map((b) => [b, { source: { builtin: `forge/${b}` } }]),
        ),
      }),
    );
    this.file(
      join(name, ".forge", "project.json"),
      `${JSON.stringify({ schema: 1, id: identity })}\n`,
    );
    return root;
  }

  private env(home: string, session: string, path = "") {
    this.refuseAfterClose();
    mkdirSync(join(this.dir, home), { recursive: true });
    return {
      ...process.env,
      PATH: `${path}${process.env["PATH"] ?? ""}`,
      HOME: join(this.dir, home),
      FORGE_DEVICE_ROOT: join(this.dir, `${home}-device`),
      FORGE_DEVICE_ID: DEVICE,
      FORGE_SESSION: session,
      FORGE_DAEMON: "0",
      FORGE_NO_BROWSER: "1",
      FORGE_CLOUD_REPLY_REFRESH_DISABLE: "1",
    };
  }

  async forge(
    cwd: string,
    env: NodeJS.ProcessEnv,
    args: readonly string[],
    input?: string,
  ): Promise<ResultEnvelope> {
    this.refuseAfterClose();
    const out = await spawnCapture("node", [forgeBin, ...args], {
      cwd,
      env,
      timeout: COMMAND_TIMEOUT_MS,
      ...(input === undefined ? {} : { input }),
    });
    this.connections();
    if (out.status === null || out.stdout.trim() === "")
      throw new Error(`forge ${args.slice(0, 2).join(" ")} gave no answer`);
    return JSON.parse(out.stdout) as ResultEnvelope;
  }

  private async admin(...args: string[]): Promise<Record<string, unknown>> {
    const reply = await this.forge(
      join(this.dir, "host"),
      this.env("host-home", "host"),
      ["serve", ...args, "--data-dir", join(this.dir, "data")],
    );
    if (!reply.ok) throw new Error(`serve ${args[0]}: ${reply.error.code}`);
    return reply.result as Record<string, unknown>;
  }

  private async key(name: string): Promise<string> {
    this.refuseAfterClose();
    const path = join(this.dir, name);
    const made = await spawnCapture(
      tool("ssh-keygen"),
      ["-q", "-t", "ed25519", "-N", "", "-C", name, "-f", path],
      { cwd: this.dir, env: process.env, timeout: 10_000 },
    );
    if (made.status !== 0) throw new Error(`ssh-keygen could not make ${name}`);
    return readFileSync(`${path}.pub`, "utf8");
  }

  async start(): Promise<void> {
    const sshd = tool("sshd");
    this.sshPort = await freePort();
    const hostKey = await this.key("host-key");
    this.file("authorized_keys", await this.key("known-key"));
    await this.key("stranger-key");
    this.file("trusted_hosts", `[127.0.0.1]:${this.sshPort} ${hostKey}`);
    this.file("no_hosts", "");
    const pidFile = join(this.dir, "sshd.pid");
    const config = this.file(
      "sshd_config",
      [
        `Port ${this.sshPort}`,
        "ListenAddress 127.0.0.1",
        `HostKey "${join(this.dir, "host-key")}"`,
        `PidFile "${pidFile}"`,
        `AuthorizedKeysFile "${join(this.dir, "authorized_keys")}"`,
        "AuthenticationMethods publickey",
        "PasswordAuthentication no",
        "KbdInteractiveAuthentication no",
        "UsePAM no",
        "StrictModes no",
        "",
      ].join("\n"),
    );
    let complaint = "";
    const listener = spawn(sshd, ["-D", "-e", "-f", config], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    this.sshd = listener;
    if (listener.pid !== undefined)
      this.own(listener.pid, processStartTime(listener.pid));
    listener.stderr.on("data", (chunk: Buffer) => (complaint += String(chunk)));
    await until("sshd to listen", () => {
      if (listener.exitCode !== null)
        throw new Error(`sshd ended early: ${this.scrub(complaint)}`);
      return (
        existsSync(pidFile) &&
        Number(readFileSync(pidFile, "utf8")) === listener.pid
      );
    });

    const root = this.checkout("host", ["serve"], PROJECT_ID);
    await this.admin("init");
    await this.admin("register", "--project", PROJECT);
    const data = ["--data-dir", join(this.dir, "data")];
    this.servePort = await freePort();
    const port = ["--port", String(this.servePort)];
    const serve = spawn(
      "node",
      [forgeBin, "serve", "start", ...data, ...port],
      {
        cwd: root,
        env: this.env("host-home", "host"),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    this.serve = serve;
    let output = "";
    const capture = (chunk: Buffer) => {
      output = (output + String(chunk)).slice(-4_000);
    };
    serve.stdout.on("data", capture);
    serve.stderr.on("data", capture);
    let failure: Error | undefined;
    serve.once("error", (error) => {
      failure = error;
    });
    try {
      await until("forge serve to answer", async () => {
        if (failure) throw failure;
        if (serve.exitCode !== null || serve.signalCode !== null)
          throw new Error("forge serve ended early");
        return fetch(`http://127.0.0.1:${this.servePort}/healthz`, {
          signal: AbortSignal.timeout(2_000),
        }).then(
          (reply) => reply.ok,
          () => false,
        );
      });
    } catch (error) {
      throw new Error(
        this.scrub(
          `${String(error)} (exit ${serve.exitCode}, signal ${serve.signalCode})\n${output.slice(-1500)}`,
        ),
        { cause: error },
      );
    }
  }

  scrub(text: string): string {
    return text.slice(-2_000).replaceAll(this.dir, "[fixture]");
  }

  client(name: string, options: ClientOptions = {}) {
    const root = this.checkout(
      name,
      ["work", "cloud"],
      options.identity ?? PROJECT_ID,
    );
    const home = options.home ?? `${name}-home`;
    const identity =
      options.authorised === false ? "stranger-key" : "known-key";
    const hostList =
      options.trustsHost === false ? "no_hosts" : "trusted_hosts";
    const log = join(this.dir, `${name}.log`);
    const config = this.file(
      `${name}.ssh_config`,
      [
        `IdentityFile "${join(this.dir, identity)}"`,
        "IdentitiesOnly yes",
        "IdentityAgent none",
        `UserKnownHostsFile "${join(this.dir, hostList)}"`,
        "GlobalKnownHostsFile /dev/null",
        "StrictHostKeyChecking yes",
        "UpdateHostKeys no",
        "",
      ].join("\n"),
    );
    mkdirSync(join(this.dir, `${name}-bin`));
    this.file(
      join(`${name}-bin`, "ssh"),
      `#!/bin/sh\nexec '${tool("ssh")}' -F '${config}' -E '${log}' "$@"\n`,
      0o755,
    );
    const env = this.env(home, name, `${join(this.dir, `${name}-bin`)}:`);
    const sshLog = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
    const call = async (...args: string[]) => {
      const reply = await this.forge(root, env, args);
      if (reply.ok) return reply.result as Record<string, unknown>;
      const { code, message } = reply.error;
      throw new Error(`${args[0]} ${args[1]}: ${code} ${message}`);
    };
    const mint = async () => {
      const device = ["device", "mint", "--project", PROJECT];
      const who = ["--device", DEVICE, "--session", name, "--ttl-ms", "600000"];
      return String((await this.admin(...device, ...who))["token"]);
    };
    const attempt = async (minted?: string) => {
      const token = minted ?? (await mint());
      const url = `ssh://${userInfo().username}@127.0.0.1:${this.sshPort}`;
      const port = ["--serve-port", String(this.servePort)];
      const target = [url, "--token-stdin", "--project", PROJECT, ...port];
      const args = ["remote", "connect", ...target];
      return { token, reply: await this.forge(root, env, args, token) };
    };
    return {
      mint,
      attempt,
      sshLog,
      binding: join(root, ".forge", "local.json"),
      credentials: join(env.FORGE_DEVICE_ROOT, "cloud", "credentials.json"),
      filesHolding: (text: string) =>
        [root, join(this.dir, home), env.FORGE_DEVICE_ROOT].flatMap((base) =>
          readdirSync(base, { recursive: true, withFileTypes: true })
            .filter((f) => f.isFile())
            .filter((f) =>
              readFileSync(join(f.parentPath, f.name)).includes(text),
            )
            .map((f) => f.name),
        ),
      connect: async () => {
        const { reply } = await attempt();
        if (reply.ok) return reply.result as Record<string, unknown>;
        const { code, message } = reply.error;
        const detail = this.scrub(sshLog());
        throw new Error(`remote connect: ${code} ${message}\n${detail}`);
      },
      status: () => call("remote", "status"),
      disconnect: () => call("remote", "disconnect"),
      write: async (title: string) =>
        String((await call("issue", "create", "--title", title))["id"]),
      read: async (id: string) =>
        (await call("issue", "show", "--id", id))["title"],
    };
  }

  own(pid: number, started: string | undefined): void {
    if (started === undefined) this.unread.add(pid);
    else this.owned.set(pid, started);
  }

  private owns(pid: number, started: string | undefined): boolean {
    return started !== undefined && this.owned.get(pid) === started;
  }

  connections(): number[] {
    const live = liveProcesses();
    const listener = this.sshd?.pid;
    if (listener === undefined) return [];
    if (!this.owns(listener, live.get(listener)?.started)) return [];
    const childrenOf = (pid: number) =>
      [...live].filter(([, { parent }]) => parent === pid);
    const direct = childrenOf(listener);
    const nested = direct.flatMap(([pid]) => childrenOf(pid));
    for (const [pid, { started }] of [...direct, ...nested])
      this.own(pid, started);
    return direct.map(([pid]) => pid);
  }

  left(): number[] {
    return [...liveProcesses()].flatMap(([pid, { started }]) =>
      this.owns(pid, started) || mentions(pid, this.dir) ? [pid] : [],
    );
  }

  private kill(pid: number): void {
    const started = processStartTime(pid);
    if (!mentions(pid, this.dir)) killOwned(pid, this.owned.get(pid));
    else if (started === undefined) this.unread.add(pid);
    else killOwned(pid, started);
  }

  async stop(): Promise<void> {
    await until("ssh sessions to end", () => this.connections().length === 0);
    this.serve?.kill("SIGTERM");
    this.sshd?.kill("SIGTERM");
    await until("every process to end", () => this.left().length === 0);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.connections();
    try {
      const running = () => this.left().filter((pid) => !this.unread.has(pid));
      await until("every process to be stopped", () => {
        const before = running();
        for (const pid of this.left()) this.kill(pid);
        return before.length === 0 && running().length === 0;
      });
    } finally {
      rmSync(this.dir, { recursive: true, force: true });
    }
    const unread = [...this.unread];
    this.unread.clear();
    if (unread.length > 0)
      throw new Error(`No start time was read for: ${unread.join(", ")}`);
  }
}
