import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createCloudHttp } from "../../src/adapters/http/index.ts";
import { validateRemoteOrigin } from "../../src/adapters/http/origin.ts";
import {
  createCloudLogin,
  type CloudLoginDeps,
} from "../../src/assembly/cloud-login.ts";
import {
  credentialStore,
  openCloudFiles,
} from "../../src/assembly/cloud-profile.ts";
import { cloudBinding } from "../../src/assembly/cloud-binding.ts";
import {
  cloudflaredTunnelArgs,
  readTunnelState,
  resolveRemote,
  runTunnelSupervisor,
  sshTunnelArgs,
  writeTunnelStateFile,
  REMOTE_TUNNEL_ENV,
  type TunnelConfig,
} from "../../src/assembly/remote-connect.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import type { ProcessPort, ProcessResult } from "../../src/ports/process.ts";
import {
  clock,
  PROJECT,
  PROJECT_ID,
  sandbox,
  tokenFor,
  type Sandbox,
} from "./cloud-fixture.ts";

setDefaultTimeout(30_000);

const TOKEN = tokenFor("0123456789abcdef");
const LAN_ORIGIN = "http://192.168.1.10:8787";
const SUPERVISOR_PID = 4242;

const result = (stdout = "", exitCode: number | null = 0): ProcessResult => ({
  exitCode,
  signal: null,
  stdout,
  stderr: "",
  timedOut: false,
  truncated: false,
  durationMs: 1,
});

interface FakeProcess {
  readonly port: ProcessPort;
  readonly runs: {
    readonly path: string;
    readonly args: readonly string[];
    readonly hasSignal: boolean;
  }[];
  readonly resolves: string[];
}

function fakeProcess(
  options: {
    readonly unavailable?: readonly string[];
    readonly tailscale?: string;
  } = {},
): FakeProcess {
  const runs: FakeProcess["runs"] = [];
  const resolves: string[] = [];
  const port: ProcessPort = {
    capability: "forge.process/v1",
    resolve: (executable) => {
      resolves.push(executable);
      return (options.unavailable ?? []).includes(executable)
        ? { kind: "unavailable", reason: "missing", remedy: "install it" }
        : { kind: "resolved", path: `/fake/bin/${executable}` };
    },
    run: (executable, args, opts) => {
      runs.push({
        path: executable.path,
        args: [...args],
        hasSignal: opts.signal !== undefined,
      });
      return Promise.resolve(
        result(
          executable.path.endsWith("tailscale")
            ? (options.tailscale ?? "{}")
            : "",
        ),
      );
    },
  };
  return { port, runs, resolves };
}

interface FakeHandoff {
  readonly calls: {
    readonly argv: readonly string[];
    readonly env: Readonly<Record<string, string>>;
  }[];
  start(
    executable: { readonly path: string },
    argv: readonly string[],
    options: {
      readonly cwd: string;
      readonly env: Readonly<Record<string, string>>;
      readonly signal?: AbortSignal;
    },
  ): Promise<void>;
}

function fakeHandoff(sb: Sandbox): FakeHandoff {
  const calls: FakeHandoff["calls"] = [];
  return {
    calls,
    start: (_executable, argv, options) => {
      calls.push({ argv: [...argv], env: options.env });
      const config = JSON.parse(options.env[REMOTE_TUNNEL_ENV] ?? "{}") as {
        transport?: string;
        localPort?: number;
        servePort?: number;
      };
      writeTunnelStateFile(sb.home, {
        schema: 1,
        pid: SUPERVISOR_PID,
        transport: config.transport ?? "ssh",
        state: "ready",
        servePort: config.servePort ?? 8787,
        origin:
          config.transport === "cloudflared"
            ? "https://unit-test.trycloudflare.com"
            : `http://127.0.0.1:${config.localPort ?? 0}`,
        updatedAt: new Date().toISOString(),
      });
      return Promise.resolve();
    },
  };
}

interface Rig {
  readonly sb: Sandbox;
  readonly clk: ReturnType<typeof clock>;
  readonly lines: string[];
  readonly healthCalls: string[];
  readonly killed: number[];
  readonly tokenPaths: string[];
  readonly alive: Set<number>;
}

function rig(
  more: Partial<CloudLoginDeps> = {},
  options: { readonly healthOk?: boolean } = {},
): {
  readonly rig: Rig;
  readonly service: ReturnType<typeof createCloudLogin>;
} {
  const sb = sandbox();
  const clk = clock();
  const lines: string[] = [];
  const healthCalls: string[] = [];
  const killed: number[] = [];
  const tokenPaths: string[] = [];
  const alive = new Set<number>([SUPERVISOR_PID]);
  const service = createCloudLogin({
    root: sb.root,
    home: sb.home,
    deviceRoot: sb.deviceRoot,
    env: { FORGE_DEVICE_ID: "dev-1", FORGE_NO_BROWSER: "1" },
    signal: new AbortController().signal,
    now: clk.now,
    wait: (ms) => {
      clk.advance(ms);
      return Promise.resolve();
    },
    progress: (line) => lines.push(line),
    readStdin: () => Promise.resolve(`${TOKEN}\n`),
    readTokenFile: (path) => {
      tokenPaths.push(path);
      return TOKEN;
    },
    healthCheck: (origin) => {
      healthCalls.push(origin);
      return Promise.resolve(options.healthOk ?? true);
    },
    pickPort: () => Promise.resolve(18787),
    processAlive: (pid) => alive.has(pid),
    killProcess: (pid) => {
      killed.push(pid);
      alive.delete(pid);
    },
    ...more,
  });
  return {
    rig: { sb, clk, lines, healthCalls, killed, tokenPaths, alive },
    service,
  };
}

async function failure(run: () => Promise<unknown>): Promise<ForgeFailure> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(ForgeFailure);
    return error as ForgeFailure;
  }
  throw new Error("expected a ForgeFailure");
}

function expectNoToken(text: string): void {
  expect(text).not.toContain(TOKEN);
  expect(text).not.toContain("fct_");
}

test("validateRemoteOrigin admits private and HTTPS origins and refuses plain public HTTP", () => {
  for (const origin of [
    "https://forge.example.test",
    "http://192.168.1.10:8787",
    "http://10.0.0.8:8787",
    "http://172.16.0.8:8787",
    "http://100.64.0.8:8787",
    "http://127.0.0.1:8787",
    "http://[::1]:8787",
    "http://localhost:8787",
    "http://servebox:8787",
    "http://servebox.tailnet.ts.net:8787",
    "http://printer.local:8787",
  ])
    expect(validateRemoteOrigin(origin)).toBe(origin);
  for (const origin of [
    "http://forge.example.test",
    "http://172.32.0.8:8787",
    "http://8.8.8.8:8787",
    "ftp://192.168.1.10:8787",
    "http://user:pw@192.168.1.10:8787",
    "http://192.168.1.10:8787/path",
  ])
    expect(() => validateRemoteOrigin(origin)).toThrow();
  expect(validateRemoteOrigin("http://forge.example.test", true)).toBe(
    "http://forge.example.test",
  );
}, 10_000);

test("ssh and cloudflared tunnel arguments carry the headless safety flags", () => {
  expect(sshTunnelArgs("user@servebox", 22, 18787, 8787)).toEqual([
    "-N",
    "-o",
    "BatchMode=yes",
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "ServerAliveInterval=30",
    "-o",
    "ServerAliveCountMax=3",
    "-p",
    "22",
    "-L",
    "127.0.0.1:18787:127.0.0.1:8787",
    "user@servebox",
  ]);
  expect(cloudflaredTunnelArgs(8787)).toEqual([
    "tunnel",
    "--url",
    "http://127.0.0.1:8787",
  ]);
}, 10_000);

test("a direct LAN connect stores the credential and binding the sync client already reads, and disconnect undoes it", async () => {
  const { rig: r, service } = rig();
  try {
    const connected = await service.remoteConnect({
      url: `${LAN_ORIGIN}/`,
      project: PROJECT,
      tokenFile: "device-token.txt",
    });
    expect(connected).toMatchObject({
      origin: LAN_ORIGIN,
      project: PROJECT,
      device: "dev-1",
      tokenId: "0123456789abcdef",
      binding: "created",
      transport: "direct",
    });
    expectNoToken(JSON.stringify(connected) + r.lines.join("\n"));
    expect(r.tokenPaths).toEqual([join(r.sb.root, "device-token.txt")]);
    expect(r.healthCalls).toEqual([LAN_ORIGIN]);
    const binding = JSON.parse(readFileSync(r.sb.binding, "utf8")) as Record<
      string,
      unknown
    >;
    expect(binding).toEqual({
      schema: 1,
      identity: PROJECT_ID,
      origin: LAN_ORIGIN,
      project: PROJECT,
    });
    const store = credentialStore(openCloudFiles(r.sb.home));
    const found = store.lookup(
      { origin: LAN_ORIGIN, identity: PROJECT_ID, project: PROJECT },
      r.clk.now(),
    );
    expect(found?.token).toBe(TOKEN);
    expect(cloudBinding(r.sb.root, r.sb.home)).toEqual({
      kind: "bound",
      identity: PROJECT_ID,
      origin: LAN_ORIGIN,
      project: PROJECT,
    });
    expect(
      createCloudHttp({ origin: LAN_ORIGIN, project: PROJECT }).origin,
    ).toBe(LAN_ORIGIN);
    const status = await service.remoteStatus({});
    expect(status).toMatchObject({
      status: "connected",
      origin: LAN_ORIGIN,
      project: PROJECT,
      device: "dev-1",
      tokenId: "0123456789abcdef",
    });
    expectNoToken(JSON.stringify(status));
    const gone = await service.remoteDisconnect({});
    expect(gone).toEqual({
      status: "disconnected",
      origin: LAN_ORIGIN,
      project: PROJECT,
      tokenId: "0123456789abcdef",
      tunnelStopped: false,
    });
    expect(existsSync(r.sb.binding)).toBe(false);
    expect(
      store.lookup(
        { origin: LAN_ORIGIN, identity: PROJECT_ID, project: PROJECT },
        r.clk.now(),
      ),
    ).toBeUndefined();
    expect(await service.remoteStatus({})).toMatchObject({
      status: "not-connected",
    });
    expect(await service.remoteDisconnect({})).toMatchObject({
      status: "not-connected",
      tunnelStopped: false,
    });
  } finally {
    r.sb.close();
  }
}, 10_000);

test("plain HTTP to a public host is refused at connect, and --insecure does not store it in a committed binding", async () => {
  const { rig: r, service } = rig();
  try {
    const failed = await failure(() =>
      service.remoteConnect({
        url: "http://forge.example.test:8787",
        project: PROJECT,
        tokenStdin: true,
      }),
    );
    expect(failed.error.code).toBe("INPUT_INVALID");
    expect(existsSync(r.sb.credentials)).toBe(false);
    expect(existsSync(r.sb.binding)).toBe(false);
    const insecure = await failure(() =>
      service.remoteConnect({
        url: "http://forge.example.test:8787",
        project: PROJECT,
        tokenStdin: true,
        insecure: true,
      }),
    );
    expect(insecure.error.code).toBe("INPUT_INVALID");
    expect(insecure.error.message).toContain("cannot be stored");
    expect(existsSync(r.sb.credentials)).toBe(false);
    expect(existsSync(r.sb.binding)).toBe(false);
  } finally {
    r.sb.close();
  }
}, 10_000);

test("exactly one token source is required, a malformed token is refused without echo, and a token in the input is refused", async () => {
  const { rig: r, service } = rig({
    readStdin: () => Promise.resolve("fct_not-a-token"),
  });
  try {
    const neither = await failure(() =>
      service.remoteConnect({ url: LAN_ORIGIN, project: PROJECT }),
    );
    expect(neither.error.code).toBe("INPUT_INVALID");
    const both = await failure(() =>
      service.remoteConnect({
        url: LAN_ORIGIN,
        project: PROJECT,
        tokenStdin: true,
        tokenFile: "device-token.txt",
      }),
    );
    expect(both.error.code).toBe("INPUT_INVALID");
    const malformed = await failure(() =>
      service.remoteConnect({
        url: LAN_ORIGIN,
        project: PROJECT,
        tokenStdin: true,
      }),
    );
    expect(malformed.error.code).toBe("INPUT_INVALID");
    expect(JSON.stringify(malformed.error)).not.toContain("fct_not-a-token");
    const inInput = await failure(() =>
      service.remoteConnect({
        url: LAN_ORIGIN,
        project: PROJECT,
        tokenStdin: true,
        token: TOKEN,
      }),
    );
    expect(inInput.error.code).toBe("INPUT_INVALID");
    expectNoToken(JSON.stringify(inInput.error));
    expect(existsSync(r.sb.credentials)).toBe(false);
  } finally {
    r.sb.close();
  }
}, 10_000);

test("an SSH connect spawns the supervisor with no token in argv or env, records the loopback origin, and disconnect kills the supervisor", async () => {
  const proc = fakeProcess();
  const probe = rig({ process: proc.port });
  const handoff = fakeHandoff(probe.rig.sb);
  const r = probe.rig;
  const service = createCloudLogin({
    root: r.sb.root,
    home: r.sb.home,
    deviceRoot: r.sb.deviceRoot,
    env: { FORGE_DEVICE_ID: "dev-1", FORGE_NO_BROWSER: "1" },
    signal: new AbortController().signal,
    now: r.clk.now,
    wait: (ms) => {
      r.clk.advance(ms);
      return Promise.resolve();
    },
    progress: (line) => r.lines.push(line),
    readStdin: () => Promise.resolve(`${TOKEN}\n`),
    readTokenFile: () => TOKEN,
    healthCheck: (origin) => {
      r.healthCalls.push(origin);
      return Promise.resolve(true);
    },
    pickPort: () => Promise.resolve(18787),
    processAlive: (pid) => r.alive.has(pid),
    killProcess: (pid) => {
      r.killed.push(pid);
      r.alive.delete(pid);
    },
    process: proc.port,
    handoff,
  });
  try {
    const connected = await service.remoteConnect({
      url: "ssh://user@serve.example.test",
      project: PROJECT,
      tokenStdin: true,
    });
    expect(connected).toMatchObject({
      origin: "http://127.0.0.1:18787",
      transport: "ssh",
      supervisorPid: SUPERVISOR_PID,
    });
    expect(handoff.calls).toHaveLength(1);
    expect(handoff.calls[0]?.argv[0]).toContain("remote-tunnel");
    const launched = JSON.stringify({
      handoff: handoff.calls,
      proc: proc.runs,
      lines: r.lines,
      health: r.healthCalls,
      connected,
    });
    expectNoToken(launched);
    const config = JSON.parse(
      handoff.calls[0]?.env[REMOTE_TUNNEL_ENV] ?? "{}",
    ) as Record<string, unknown>;
    expect(config).toMatchObject({
      transport: "ssh",
      destination: "user@serve.example.test",
      sshPort: 22,
      localPort: 18787,
      servePort: 8787,
    });
    expect(readTunnelState(r.sb.home)?.state).toBe("ready");
    const status = await service.remoteStatus({});
    expect(status).toMatchObject({
      status: "connected",
      origin: "http://127.0.0.1:18787",
      transport: "ssh",
      supervisorPid: SUPERVISOR_PID,
      tunnelState: "ready",
    });
    const gone = await service.remoteDisconnect({});
    expect(gone.tunnelStopped).toBe(true);
    expect(r.killed).toEqual([SUPERVISOR_PID]);
    expect(readTunnelState(r.sb.home)).toBeUndefined();
  } finally {
    r.sb.close();
  }
}, 10_000);

test("an SSH connect with no ssh executable is unavailable and stores nothing", async () => {
  const proc = fakeProcess({ unavailable: ["ssh"] });
  const { rig: r, service } = rig({ process: proc.port });
  try {
    const failed = await failure(() =>
      service.remoteConnect({
        url: "ssh://user@serve.example.test",
        project: PROJECT,
        tokenStdin: true,
      }),
    );
    expect(failed.error.code).toBe("UNAVAILABLE");
    expect(failed.error.repair).toContain("OpenSSH");
    expect(existsSync(r.sb.credentials)).toBe(false);
    expect(existsSync(r.sb.binding)).toBe(false);
  } finally {
    r.sb.close();
  }
}, 10_000);

test("a cloudflared connect records the quick-tunnel URL the supervisor reports", async () => {
  const proc = fakeProcess();
  const probe = rig({ process: proc.port });
  const handoff = fakeHandoff(probe.rig.sb);
  const r = probe.rig;
  const service = createCloudLogin({
    root: r.sb.root,
    home: r.sb.home,
    deviceRoot: r.sb.deviceRoot,
    env: { FORGE_DEVICE_ID: "dev-1", FORGE_NO_BROWSER: "1" },
    signal: new AbortController().signal,
    now: r.clk.now,
    wait: (ms) => {
      r.clk.advance(ms);
      return Promise.resolve();
    },
    progress: (line) => r.lines.push(line),
    readStdin: () => Promise.resolve(`${TOKEN}\n`),
    readTokenFile: () => TOKEN,
    healthCheck: (origin) => {
      r.healthCalls.push(origin);
      return Promise.resolve(true);
    },
    pickPort: () => Promise.resolve(18787),
    processAlive: (pid) => r.alive.has(pid),
    killProcess: (pid) => {
      r.killed.push(pid);
      r.alive.delete(pid);
    },
    process: proc.port,
    handoff,
  });
  try {
    const connected = await service.remoteConnect({
      url: "cloudflared://8787",
      project: PROJECT,
      tokenFile: "device-token.txt",
    });
    expect(connected).toMatchObject({
      origin: "https://unit-test.trycloudflare.com",
      transport: "cloudflared",
    });
    expect(connected.guidance).toContain(
      "cloudflared tunnel --url http://127.0.0.1:8787",
    );
    expectNoToken(JSON.stringify(connected));
    expect(r.healthCalls).toEqual(["https://unit-test.trycloudflare.com"]);
  } finally {
    r.sb.close();
  }
}, 10_000);

test("a tailscale connect resolves the tailnet DNS name through the fake tailscale CLI", async () => {
  const tailscale = JSON.stringify({
    Self: { DNSName: "client.tailnet.ts.net.", HostName: "client" },
    Peer: {
      peer1: { DNSName: "servebox.tailnet.ts.net.", HostName: "servebox" },
    },
  });
  const proc = fakeProcess({ tailscale });
  const { rig: r, service } = rig({ process: proc.port });
  try {
    const connected = await service.remoteConnect({
      url: "tailscale://servebox",
      project: PROJECT,
      tokenFile: "device-token.txt",
    });
    expect(connected).toMatchObject({
      origin: "http://servebox.tailnet.ts.net:8787",
      transport: "tailscale",
    });
    expect(connected.guidance).toContain("first-boot");
    expect(proc.runs[0]?.args).toEqual(["status", "--json"]);
    expectNoToken(JSON.stringify(connected) + JSON.stringify(proc.runs));
  } finally {
    r.sb.close();
  }
}, 10_000);

test("a tailscale connect without the tailscale CLI is unavailable and stores nothing", async () => {
  const proc = fakeProcess({ unavailable: ["tailscale"] });
  const { rig: r, service } = rig({ process: proc.port });
  try {
    const failed = await failure(() =>
      service.remoteConnect({
        url: "tailscale://servebox",
        project: PROJECT,
        tokenStdin: true,
      }),
    );
    expect(failed.error.code).toBe("UNAVAILABLE");
    expect(existsSync(r.sb.credentials)).toBe(false);
  } finally {
    r.sb.close();
  }
}, 10_000);

test("a failed health check stores nothing", async () => {
  const { rig: r, service } = rig({}, { healthOk: false });
  try {
    const failed = await failure(() =>
      service.remoteConnect({
        url: LAN_ORIGIN,
        project: PROJECT,
        tokenStdin: true,
      }),
    );
    expect(failed.error.code).toBe("UNAVAILABLE");
    expect(existsSync(r.sb.credentials)).toBe(false);
    expect(existsSync(r.sb.binding)).toBe(false);
  } finally {
    r.sb.close();
  }
}, 10_000);

test("a second connect to a different origin conflicts and keeps the first binding", async () => {
  const { rig: r, service } = rig();
  try {
    await service.remoteConnect({
      url: LAN_ORIGIN,
      project: PROJECT,
      tokenStdin: true,
    });
    const failed = await failure(() =>
      service.remoteConnect({
        url: "http://192.168.1.11:8787",
        project: PROJECT,
        tokenStdin: true,
      }),
    );
    expect(failed.error.code).toBe("INPUT_CONFLICT");
    const binding = JSON.parse(readFileSync(r.sb.binding, "utf8")) as Record<
      string,
      unknown
    >;
    expect(binding.origin).toBe(LAN_ORIGIN);
  } finally {
    r.sb.close();
  }
}, 10_000);

test("status before any connect writes nothing and creates no device identity", async () => {
  const { rig: r, service } = rig();
  try {
    expect(await service.remoteStatus({})).toEqual({
      status: "not-connected",
      device: "dev-1",
    });
    expect(existsSync(join(r.sb.deviceRoot, "device-id"))).toBe(false);
    expect(existsSync(r.sb.credentials)).toBe(false);
    expect(existsSync(r.sb.binding)).toBe(false);
  } finally {
    r.sb.close();
  }
}, 10_000);

test("resolveRemote refuses credentials and paths in direct URLs", async () => {
  const { rig: r } = rig();
  try {
    const deps = {
      root: r.sb.root,
      home: r.sb.home,
      deviceRoot: r.sb.deviceRoot,
      env: {},
      signal: new AbortController().signal,
    };
    await expect(
      resolveRemote("https://user:pw@forge.example.test", {}, deps),
    ).rejects.toMatchObject({ error: { code: "INPUT_INVALID" } });
    await expect(
      resolveRemote("https://forge.example.test/base", {}, deps),
    ).rejects.toMatchObject({ error: { code: "INPUT_INVALID" } });
    await expect(
      resolveRemote("gopher://forge.example.test", {}, deps),
    ).rejects.toMatchObject({ error: { code: "INPUT_INVALID" } });
  } finally {
    r.sb.close();
  }
}, 10_000);

test("the tunnel supervisor health-checks, backs off, and reconnects until stopped", async () => {
  const controller = new AbortController();
  const states: string[] = [];
  const waits: number[] = [];
  let virtualNow = 0;
  let runs = 0;
  let healthCalls = 0;
  const port: ProcessPort = {
    capability: "forge.process/v1",
    resolve: () => ({ kind: "resolved", path: "/fake/bin/ssh" }),
    run: (_executable, _args, opts) => {
      runs += 1;
      return new Promise<ProcessResult>((resolveRun) => {
        opts.signal?.addEventListener(
          "abort",
          () => resolveRun(result("", null)),
          { once: true },
        );
        if (opts.signal?.aborted) resolveRun(result("", null));
      });
    },
  };
  const config: TunnelConfig = {
    transport: "ssh",
    destination: "user@serve.example.test",
    sshPort: 22,
    localPort: 18787,
    servePort: 8787,
    home: "/fake/home",
    cwd: "/fake/root",
  };
  await runTunnelSupervisor(config, {
    process: port,
    env: {},
    cwd: "/fake/root",
    healthCheck: () => {
      healthCalls += 1;
      if (healthCalls >= 5) {
        controller.abort();
        return Promise.resolve(true);
      }
      return Promise.resolve(false);
    },
    wait: (ms) => {
      waits.push(ms);
      virtualNow += ms;
      return Promise.resolve();
    },
    now: () => virtualNow,
    writeState: (state) => states.push(state.state),
    signal: controller.signal,
    startupTimeoutMs: 300,
    healthIntervalMs: 100,
    backoffBaseMs: 250,
    backoffMaxMs: 30_000,
  });
  expect(runs).toBe(2);
  expect(waits).toContain(250);
  expect(states).toEqual([
    "starting",
    "backoff",
    "starting",
    "ready",
    "stopped",
  ]);
}, 10_000);

test("the tunnel supervisor reads the cloudflared quick-tunnel URL from its output and health-checks it", async () => {
  const controller = new AbortController();
  const states: { readonly state: string; readonly origin?: string }[] = [];
  const healthOrigins: string[] = [];
  const seenArgs: string[][] = [];
  const port: ProcessPort = {
    capability: "forge.process/v1",
    resolve: () => ({ kind: "resolved", path: "/fake/bin/cloudflared" }),
    run: (_executable, args, opts) => {
      seenArgs.push([...args]);
      opts.observer?.push(
        "stderr",
        new TextEncoder().encode("INF | https://abc-def.trycloudflare.com |\n"),
      );
      return new Promise<ProcessResult>((resolveRun) => {
        opts.signal?.addEventListener(
          "abort",
          () => resolveRun(result("", null)),
          { once: true },
        );
        if (opts.signal?.aborted) resolveRun(result("", null));
      });
    },
  };
  const config: TunnelConfig = {
    transport: "cloudflared",
    servePort: 8787,
    home: "/fake/home",
    cwd: "/fake/root",
  };
  await runTunnelSupervisor(config, {
    process: port,
    env: {},
    cwd: "/fake/root",
    healthCheck: (origin) => {
      healthOrigins.push(origin);
      controller.abort();
      return Promise.resolve(true);
    },
    wait: () => Promise.resolve(),
    writeState: (state) =>
      states.push({
        state: state.state,
        ...(state.origin === undefined ? {} : { origin: state.origin }),
      }),
    signal: controller.signal,
  });
  expect(seenArgs).toEqual([[...cloudflaredTunnelArgs(8787)]]);
  expect(healthOrigins).toEqual(["https://abc-def.trycloudflare.com"]);
  expect(states).toContainEqual({
    state: "ready",
    origin: "https://abc-def.trycloudflare.com",
  });
  expect(states.at(-1)?.state).toBe("stopped");
}, 10_000);
