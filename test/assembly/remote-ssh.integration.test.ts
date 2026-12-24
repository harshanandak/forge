import { expect, test } from "bun:test";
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
import { OTHER_PROJECT_ID, PROJECT_ID } from "./cloud-fixture.ts";

const forgeBin = resolve(import.meta.dirname, "../../dist/bin/forge.js");
const notLinux = process.platform !== "linux";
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

async function until(
  what: string,
  done: () => boolean | Promise<boolean>,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await done())) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting: ${what}`);
    await Bun.sleep(50);
  }
}

function livePids(): Map<number, number> {
  const parents = new Map<number, number>();
  for (const name of readdirSync("/proc").filter((n) => /^\d+$/.test(n)))
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      const [state, parent] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (state !== "Z") parents.set(Number(name), Number(parent));
    } catch {
      continue;
    }
  return parents;
}

function childrenOf(pid: number | undefined): number[] {
  return [...livePids()].flatMap(([child, parent]) =>
    parent === pid ? [child] : [],
  );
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

async function withHost(run: (host: Host) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "forge-real-ssh-"));
  const host = new Host(dir);
  try {
    await host.start();
    await run(host);
    await host.stop();
    expect(host.left()).toEqual([]);
  } finally {
    await host.close();
  }
}

class Host {
  readonly dir: string;
  readonly sessions = new Set<number>();
  servePort = 0;
  sshPort = 0;
  sshd: ChildProcess | undefined;
  serve: ChildProcess | undefined;

  constructor(dir: string) {
    this.dir = dir;
  }

  private file(name: string, text: string, mode = 0o600): string {
    const path = join(this.dir, name);
    writeFileSync(path, text, { mode });
    return path;
  }

  private checkout(name: string, blocks: readonly string[], identity: string) {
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
    const out = await spawnCapture("node", [forgeBin, ...args], {
      cwd,
      env,
      timeout: COMMAND_TIMEOUT_MS,
      ...(input === undefined ? {} : { input }),
    });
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
    this.servePort = await freePort();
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
        `HostKey ${join(this.dir, "host-key")}`,
        `PidFile ${pidFile}`,
        `AuthorizedKeysFile ${join(this.dir, "authorized_keys")}`,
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
    const port = ["--port", String(this.servePort)];
    this.serve = spawn("node", [forgeBin, "serve", "start", ...data, ...port], {
      cwd: root,
      env: this.env("host-home", "host"),
      stdio: "ignore",
    });
    await until("forge serve to answer", () =>
      fetch(`http://127.0.0.1:${this.servePort}/healthz`, {
        signal: AbortSignal.timeout(2_000),
      }).then(
        (reply) => reply.ok,
        () => false,
      ),
    );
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
    const hosts = options.trustsHost === false ? "no_hosts" : "trusted_hosts";
    const log = join(this.dir, `${name}.log`);
    const config = this.file(
      `${name}.ssh_config`,
      [
        `IdentityFile ${join(this.dir, identity)}`,
        "IdentitiesOnly yes",
        "IdentityAgent none",
        `UserKnownHostsFile ${join(this.dir, hosts)}`,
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
    const attempt = async () => {
      const mint = ["device", "mint", "--project", PROJECT];
      const who = ["--device", DEVICE, "--session", name, "--ttl-ms", "600000"];
      const token = String((await this.admin(...mint, ...who))["token"]);
      const url = `ssh://${userInfo().username}@127.0.0.1:${this.sshPort}`;
      const port = ["--serve-port", String(this.servePort)];
      const target = [url, "--token-stdin", "--project", PROJECT, ...port];
      const args = ["remote", "connect", ...target];
      return { token, reply: await this.forge(root, env, args, token) };
    };
    return {
      attempt,
      sshLog,
      binding: join(root, ".forge", "cloud.json"),
      credentials: join(this.dir, home, ".forge", "cloud", "credentials.json"),
      filesHolding: (text: string) =>
        [root, join(this.dir, home)].flatMap((base) =>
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

  connections(): number[] {
    const direct = childrenOf(this.sshd?.pid);
    for (const pid of direct.flatMap((p) => [p, ...childrenOf(p)]))
      this.sessions.add(pid);
    return direct;
  }

  left(): number[] {
    return [...livePids().keys()].filter(
      (pid) => this.sessions.has(pid) || mentions(pid, this.dir),
    );
  }

  async stop(): Promise<void> {
    await until("ssh sessions to end", () => this.connections().length === 0);
    this.serve?.kill("SIGTERM");
    this.sshd?.kill("SIGTERM");
    await until("every process to end", () => this.left().length === 0);
  }

  async close(): Promise<void> {
    this.connections();
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      for (const pid of this.left())
        try {
          process.kill(pid, signal);
        } catch {
          continue;
        }
      const ended = () => this.left().length === 0;
      await until("cleanup", ended, 5_000).catch(() => undefined);
    }
    rmSync(this.dir, { recursive: true, force: true });
  }
}

test.skipIf(notLinux)(
  "two checkouts share issues over real ssh, one disconnects alone, and a dropped connection comes back",
  () =>
    withHost(async (host) => {
      const home = "laptop";
      const one = host.client("one", { home, identity: PROJECT_ID });
      const two = host.client("two", { home, identity: OTHER_PROJECT_ID });

      const first = await one.connect();
      expect(first["transport"]).toBe("ssh");
      const written = await one.write("Written through the first tunnel");
      const second = await two.connect();
      expect(second["supervisorPid"]).not.toBe(first["supervisorPid"]);
      expect(second["origin"]).not.toBe(first["origin"]);
      expect(await two.read(written)).toBe("Written through the first tunnel");
      expect(host.connections()).toHaveLength(2);

      expect(await one.disconnect()).toMatchObject({
        status: "disconnected",
        tunnelStopped: true,
      });
      expect(await one.status()).toMatchObject({ status: "not-connected" });
      const running = {
        status: "connected",
        transport: "ssh",
        tunnelState: "ready",
        supervisorPid: second["supervisorPid"],
      };
      expect(await two.status()).toMatchObject(running);
      const alone = await two.write("Written after the first left");
      expect(await two.read(alone)).toBe("Written after the first left");

      await until("one connection", () => host.connections().length === 1);
      const dropped = host.connections()[0]!;
      process.kill(dropped, "SIGTERM");
      await until("a new connection", () => {
        const now = host.connections();
        return now.length === 1 && now[0] !== dropped;
      });
      await until(
        "the tunnel to be ready again",
        async () => (await two.status())["tunnelState"] === "ready",
      );
      expect(await two.status()).toMatchObject(running);
      const after = await two.write("Written after the drop");
      expect(await two.read(after)).toBe("Written after the drop");

      expect(await two.disconnect()).toMatchObject({ tunnelStopped: true });
    }),
  90_000,
);

test.skipIf(notLinux)(
  "an unknown host key and an unauthorised key are refused and save no remote or credential",
  () =>
    withHost(async (host) => {
      const refusals = [
        [
          host.client("unknown-host", { trustsHost: false }),
          "Host key verification failed",
        ],
        [
          host.client("unknown-key", { authorised: false }),
          "Permission denied (publickey)",
        ],
      ] as const;
      await Promise.all(
        refusals.map(async ([client, reason]) => {
          const { reply, token } = await client.attempt();
          expect(reply).toMatchObject({
            ok: false,
            error: { code: "UNAVAILABLE" },
          });
          expect(client.sshLog().includes(reason), reason).toBe(true);
          expect(existsSync(client.binding)).toBe(false);
          expect(existsSync(client.credentials)).toBe(false);
          expect(client.filesHolding(token)).toEqual([]);
          expect(await client.status()).toMatchObject({
            status: "not-connected",
          });
        }),
      );
    }),
  90_000,
);
