import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createCloudHttp } from "../../src/adapters/http/index.ts";
import { validateRemoteOrigin } from "../../src/adapters/http/origin.ts";
import { openAuthorityLock } from "../../src/adapters/store-sqlite/authority-lock.ts";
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
  runRemoteTunnelProcess,
  runTunnelSupervisor,
  sshTunnelArgs,
  tunnelEnvironment,
  tunnelOwner,
  writeTunnelStateFile,
  REMOTE_TUNNEL_ENV,
  type TunnelConfig,
} from "../../src/assembly/remote-connect.ts";
import { wireDeviceId } from "../../src/assembly/wire-device.ts";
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
const FAKE_STARTED_AT = "fake-start-time";
const FAKE_COMMAND = "fake-node remote-tunnel";
const ownerFor = (sb: Sandbox) =>
  tunnelOwner(sb.root, wireDeviceId("dev-1"), PROJECT_ID, PROJECT);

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

const TAILSCALE_STATUS = JSON.stringify({
  Self: {
    DNSName: "client.tailnet.ts.net.",
    HostName: "client",
    TailscaleIPs: ["100.64.1.1"],
  },
  Peer: {
    peer1: {
      DNSName: "servebox.tailnet.ts.net.",
      HostName: "ServeBox-Host",
      TailscaleIPs: ["fd7a:115c:a1e0::2", "100.64.1.2"],
    },
  },
});

function tailscaleService(status: string, resolvable: boolean) {
  const resolvedNames: string[] = [];
  const deps = {
    readTailscaleStatus: () => Promise.resolve(status),
    hostnameResolvable: (hostname: string) => {
      resolvedNames.push(hostname);
      return Promise.resolve(resolvable);
    },
  };
  const made = rig(deps);
  return { resolvedNames, rig: made.rig, service: made.service };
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
      readonly onStarted?: (pid: number) => void;
    },
  ): Promise<void>;
}

function fakeHandoff(
  sb: Sandbox,
  options: {
    readonly pid?: number;
    readonly pidSequence?: readonly number[];
    readonly cloudflaredOrigin?: string;
    readonly writeState?: boolean;
    readonly startedAt?: string;
    readonly alive?: Set<number>;
    readonly onStart?: () => void;
  } = {},
): FakeHandoff {
  const calls: FakeHandoff["calls"] = [];
  return {
    calls,
    start: (_executable, argv, options2) => {
      calls.push({ argv: [...argv], env: options2.env });
      const pid =
        options.pidSequence?.[calls.length - 1] ??
        options.pid ??
        SUPERVISOR_PID + calls.length - 1;
      options.onStart?.();
      options2.onStarted?.(pid);
      options.alive?.add(pid);
      if (options.writeState === false) return Promise.resolve();
      const config = JSON.parse(options2.env[REMOTE_TUNNEL_ENV] ?? "{}") as {
        transport?: string;
        localPort?: number;
        servePort?: number;
        destination?: string;
        sshPort?: number;
        owner?: { checkout: string; identity: string; project: string };
      };
      writeTunnelStateFile(sb.home, {
        schema: 1,
        pid,
        transport: config.transport ?? "ssh",
        state: "ready",
        servePort: config.servePort ?? 8787,
        origin:
          config.transport === "cloudflared"
            ? (options.cloudflaredOrigin ??
              "https://unit-test.trycloudflare.com")
            : `http://127.0.0.1:${config.localPort ?? 0}`,
        ...(config.transport === "ssh" && config.localPort !== undefined
          ? { localPort: config.localPort }
          : {}),
        ...(config.destination === undefined
          ? {}
          : { destination: config.destination }),
        ...(config.sshPort === undefined ? {} : { sshPort: config.sshPort }),
        updatedAt: new Date().toISOString(),
        startedAt: options.startedAt ?? FAKE_STARTED_AT,
        command: FAKE_COMMAND,
        ...(config.owner === undefined ? {} : { owner: config.owner }),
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
    processIdentity: () => ({
      startedAt: FAKE_STARTED_AT,
      command: FAKE_COMMAND,
    }),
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

test("a direct connect never stops a tunnel recorded by another checkout", async () => {
  const { rig: r, service } = rig();
  try {
    writeTunnelStateFile(r.sb.home, {
      schema: 1,
      pid: SUPERVISOR_PID,
      transport: "ssh",
      state: "ready",
      servePort: 8787,
      origin: "http://127.0.0.1:18787",
      localPort: 18787,
      updatedAt: new Date().toISOString(),
      startedAt: FAKE_STARTED_AT,
      command: FAKE_COMMAND,
      owner: {
        checkout: "another-checkout",
        identity: PROJECT_ID,
        project: PROJECT,
      },
    });
    const connected = await service.remoteConnect({
      url: LAN_ORIGIN,
      project: PROJECT,
      tokenStdin: true,
    });
    expect(connected.transport).toBe("direct");
    expect(r.killed).toEqual([]);
    expect(r.alive.has(SUPERVISOR_PID)).toBe(true);
    expect(readTunnelState(r.sb.home)?.pid).toBe(SUPERVISOR_PID);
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
    processIdentity: () => ({
      startedAt: FAKE_STARTED_AT,
      command: FAKE_COMMAND,
    }),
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

test("tunnel start and stop run inside the project write-authority lock", async () => {
  const proc = fakeProcess();
  const probe = rig({ process: proc.port });
  const r = probe.rig;
  let depth = 0;
  const depths: number[] = [];
  const openAuthority = async (root: string) => {
    const inner = await openAuthorityLock(root);
    return {
      enter(check: () => void) {
        depth += 1;
        const exit = inner.enter(check);
        const wrapped = () => {
          depth -= 1;
          exit();
        };
        return exit.verify === undefined
          ? wrapped
          : Object.assign(wrapped, { verify: exit.verify });
      },
      close() {
        inner.close();
      },
    };
  };
  const handoff = fakeHandoff(r.sb, {
    alive: r.alive,
    onStart: () => depths.push(depth),
  });
  const deps = {
    root: r.sb.root,
    home: r.sb.home,
    deviceRoot: r.sb.deviceRoot,
    env: { FORGE_DEVICE_ID: "dev-1", FORGE_NO_BROWSER: "1" },
    signal: new AbortController().signal,
    now: r.clk.now,
    wait: (ms: number) => {
      r.clk.advance(ms);
      return Promise.resolve();
    },
    readStdin: () => Promise.resolve(`${TOKEN}\n`),
    readTokenFile: () => TOKEN,
    healthCheck: () => Promise.resolve(true),
    pickPort: () => Promise.resolve(18787),
    processAlive: (pid: number) => r.alive.has(pid),
    processIdentity: () => ({
      startedAt: FAKE_STARTED_AT,
      command: FAKE_COMMAND,
    }),
    killProcess: (pid: number) => {
      depths.push(depth);
      r.killed.push(pid);
      r.alive.delete(pid);
    },
    process: proc.port,
    handoff,
    openAuthority,
  };
  const service = createCloudLogin(deps);
  try {
    await service.remoteConnect({
      url: "ssh://user@serve.example.test",
      project: PROJECT,
      tokenStdin: true,
    });
    await service.remoteDisconnect({});
    expect(depths).toEqual([1, 1]);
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
    processIdentity: () => ({
      startedAt: FAKE_STARTED_AT,
      command: FAKE_COMMAND,
    }),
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

test("a tailscale connect reports the DNS address when the tailnet name resolves", async () => {
  const {
    resolvedNames,
    rig: r,
    service,
  } = tailscaleService(TAILSCALE_STATUS, true);
  try {
    const connected = await service.remoteConnect({
      url: "tailscale://servebox",
      project: PROJECT,
      tokenFile: "device-token.txt",
    });
    expect(connected).toMatchObject({
      origin: "http://servebox.tailnet.ts.net:8787",
      transport: "tailscale",
      tailscaleAddress: "servebox.tailnet.ts.net",
    });
    expect(connected.guidance).toContain("first-boot");
    expect(resolvedNames).toEqual(["servebox.tailnet.ts.net"]);
    expectNoToken(JSON.stringify(connected));
  } finally {
    r.sb.close();
  }
}, 10_000);

test("the default tailscale status reader runs tailscale status --json", async () => {
  const proc = fakeProcess({ tailscale: TAILSCALE_STATUS });
  const deps = {
    process: proc.port,
    hostnameResolvable: () => Promise.resolve(true),
  };
  const { rig: r, service } = rig(deps);
  try {
    await service.remoteConnect({
      url: "tailscale://servebox",
      project: PROJECT,
      tokenFile: "device-token.txt",
    });
    expect(proc.runs[0]?.args).toEqual(["status", "--json"]);
  } finally {
    r.sb.close();
  }
}, 10_000);

test("a tailscale connect falls back to the peer IPv4 address when its DNS name does not resolve", async () => {
  const {
    resolvedNames,
    rig: r,
    service,
  } = tailscaleService(TAILSCALE_STATUS, false);
  try {
    const connected = await service.remoteConnect({
      url: "tailscale://servebox",
      project: PROJECT,
      tokenFile: "device-token.txt",
    });
    expect(connected).toMatchObject({
      origin: "http://100.64.1.2:8787",
      transport: "tailscale",
      tailscaleAddress: "100.64.1.2",
    });
    expect(resolvedNames).toEqual(["servebox.tailnet.ts.net"]);
    expect(r.healthCalls).toEqual(["http://100.64.1.2:8787"]);
    expectNoToken(JSON.stringify(connected));
  } finally {
    r.sb.close();
  }
}, 10_000);

test("a tailscale lookup that never settles falls back to the peer IP after the timeout", async () => {
  const { rig: r } = rig();
  try {
    await expect(
      resolveRemote(
        "tailscale://servebox",
        {},
        {
          root: r.sb.root,
          home: r.sb.home,
          deviceRoot: r.sb.deviceRoot,
          env: {},
          signal: new AbortController().signal,
          readTailscaleStatus: () => Promise.resolve(TAILSCALE_STATUS),
          hostnameResolvable: () => new Promise<boolean>(() => {}),
          tailscaleDnsTimeoutMs: 10,
        },
      ),
    ).resolves.toMatchObject({
      origin: "http://100.64.1.2:8787",
      tailscaleAddress: "100.64.1.2",
    });
  } finally {
    r.sb.close();
  }
}, 10_000);

test("a tailscale lookup aborts promptly when the caller signal fires", async () => {
  const { rig: r } = rig();
  const controller = new AbortController();
  let signalLookupStarted: () => void = () => undefined;
  const lookupStarted = new Promise<void>((resolveStarted) => {
    signalLookupStarted = resolveStarted;
  });
  try {
    const pending = resolveRemote(
      "tailscale://servebox",
      {},
      {
        root: r.sb.root,
        home: r.sb.home,
        deviceRoot: r.sb.deviceRoot,
        env: {},
        signal: controller.signal,
        readTailscaleStatus: () => Promise.resolve(TAILSCALE_STATUS),
        hostnameResolvable: () => {
          signalLookupStarted();
          return new Promise<boolean>(() => {});
        },
      },
    );
    await lookupStarted;
    controller.abort();
    const failed = await failure(() => pending);
    expect(failed.error.code).toBe("INVOCATION_CANCELLED");
  } finally {
    r.sb.close();
  }
}, 10_000);

test("a tailscale connect falls back to IPv6 only when the peer has no IPv4 address", async () => {
  const status = JSON.stringify({
    Self: { DNSName: "client.tailnet.ts.net.", HostName: "client" },
    Peer: {
      peer1: {
        DNSName: "servebox.tailnet.ts.net.",
        HostName: "servebox",
        TailscaleIPs: ["fd7a:115c:a1e0::2"],
      },
    },
  });
  const { rig: r, service } = tailscaleService(status, false);
  try {
    const connected = await service.remoteConnect({
      url: "tailscale://servebox",
      project: PROJECT,
      tokenFile: "device-token.txt",
    });
    expect(connected).toMatchObject({
      origin: "http://[fd7a:115c:a1e0::2]:8787",
      tailscaleAddress: "fd7a:115c:a1e0::2",
    });
  } finally {
    r.sb.close();
  }
}, 10_000);

test("tailscale machine matching accepts the host name, first DNS label and full MagicDNS name case-insensitively", async () => {
  const { rig: r } = rig();
  const resolvedNames: string[] = [];
  const deps = {
    root: r.sb.root,
    home: r.sb.home,
    deviceRoot: r.sb.deviceRoot,
    env: {},
    signal: new AbortController().signal,
    readTailscaleStatus: () => Promise.resolve(TAILSCALE_STATUS),
    hostnameResolvable: (hostname: string) => {
      resolvedNames.push(hostname);
      return Promise.resolve(true);
    },
  };
  try {
    for (const url of [
      "tailscale://servebox",
      "tailscale://SERVEBOX-host",
      "tailscale://servebox.tailnet.ts.net",
    ]) {
      await expect(resolveRemote(url, {}, deps)).resolves.toMatchObject({
        origin: "http://servebox.tailnet.ts.net:8787",
        tailscaleAddress: "servebox.tailnet.ts.net",
      });
    }
    expect(resolvedNames).toEqual([
      "servebox.tailnet.ts.net",
      "servebox.tailnet.ts.net",
      "servebox.tailnet.ts.net",
    ]);
  } finally {
    r.sb.close();
  }
}, 10_000);

test("a tailscale connect without a matching peer names the status lookup that was tried", async () => {
  const status = JSON.stringify({
    Self: { DNSName: "client.tailnet.ts.net.", HostName: "client" },
    Peer: {},
  });
  const { rig: r, service } = tailscaleService(status, false);
  try {
    const failed = await failure(() =>
      service.remoteConnect({
        url: "tailscale://missingbox",
        project: PROJECT,
        tokenStdin: true,
      }),
    );
    expect(failed.error.code).toBe("INPUT_INVALID");
    expect(failed.error.message).toContain("tailscale status --json");
    expect(failed.error.message).toContain("missingbox");
    expect(failed.error.message).not.toContain("health check");
    expect(r.healthCalls).toEqual([]);
    expect(existsSync(r.sb.credentials)).toBe(false);
  } finally {
    r.sb.close();
  }
}, 10_000);

test("a tailscale connect with an unresolvable name and no peer IP names both facts", async () => {
  const status = JSON.stringify({
    Self: { DNSName: "client.tailnet.ts.net.", HostName: "client" },
    Peer: {
      peer1: {
        DNSName: "servebox.tailnet.ts.net.",
        HostName: "servebox",
        TailscaleIPs: [],
      },
    },
  });
  const { rig: r, service } = tailscaleService(status, false);
  try {
    const failed = await failure(() =>
      service.remoteConnect({
        url: "tailscale://servebox",
        project: PROJECT,
        tokenStdin: true,
      }),
    );
    expect(failed.error.code).toBe("UNAVAILABLE");
    expect(failed.error.message).toContain("servebox.tailnet.ts.net");
    expect(failed.error.message).toContain("TailscaleIPs");
    expect(failed.error.message).not.toContain("health check");
    expect(r.healthCalls).toEqual([]);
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
    expect(failed.error.message).toContain("tailscale status --json");
    expect(failed.error.message).not.toContain("health check");
    expect(r.healthCalls).toEqual([]);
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
    writeState: (state) => {
      states.push(state.state);
    },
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
    writeState: (state) => {
      states.push({
        state: state.state,
        ...(state.origin === undefined ? {} : { origin: state.origin }),
      });
    },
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

test("the tunnel supervisor records its process start time and command line in the tunnel state", async () => {
  const controller = new AbortController();
  const states: {
    readonly state: string;
    readonly startedAt?: string;
    readonly command?: string;
  }[] = [];
  const port: ProcessPort = {
    capability: "forge.process/v1",
    resolve: () => ({ kind: "resolved", path: "/fake/bin/ssh" }),
    run: (_executable, _args, opts) =>
      new Promise<ProcessResult>((resolveRun) => {
        opts.signal?.addEventListener(
          "abort",
          () => resolveRun(result("", null)),
          { once: true },
        );
      }),
  };
  await runTunnelSupervisor(
    {
      transport: "ssh",
      destination: "user@serve.example.test",
      sshPort: 22,
      localPort: 18787,
      servePort: 8787,
      home: "/fake/home",
      cwd: "/fake/root",
    },
    {
      process: port,
      env: {},
      cwd: "/fake/root",
      healthCheck: () => {
        controller.abort();
        return Promise.resolve(true);
      },
      wait: () => Promise.resolve(),
      processStartTime: () => FAKE_STARTED_AT,
      commandLine: FAKE_COMMAND,
      writeState: (state) => {
        const captured = state as {
          readonly startedAt?: string;
          readonly command?: string;
        };
        states.push({
          state: state.state,
          ...(captured.startedAt === undefined
            ? {}
            : { startedAt: captured.startedAt }),
          ...(captured.command === undefined
            ? {}
            : { command: captured.command }),
        });
      },
      signal: controller.signal,
    },
  );
  expect(states).toContainEqual({
    state: "ready",
    startedAt: FAKE_STARTED_AT,
    command: FAKE_COMMAND,
  });
}, 10_000);

test("an SSH connect without --project leaves no supervisor running and stores nothing", async () => {
  const proc = fakeProcess();
  const { rig: r, service } = rig({ process: proc.port });
  const handoff = fakeHandoff(r.sb);
  const withHandoff = createCloudLogin({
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
    readStdin: () => Promise.resolve(`${TOKEN}\n`),
    readTokenFile: () => TOKEN,
    healthCheck: () => Promise.resolve(true),
    pickPort: () => Promise.resolve(18787),
    processAlive: (pid) => r.alive.has(pid),
    processIdentity: () => ({
      startedAt: FAKE_STARTED_AT,
      command: FAKE_COMMAND,
    }),
    killProcess: (pid) => {
      r.killed.push(pid);
      r.alive.delete(pid);
    },
    process: proc.port,
    handoff,
  });
  void service;
  try {
    const failed = await failure(() =>
      withHandoff.remoteConnect({
        url: "ssh://user@serve.example.test",
        tokenStdin: true,
      }),
    );
    expect(failed.error.code).toBe("INPUT_INVALID");
    expect(
      handoff.calls.length === 0 ||
        (r.killed.includes(SUPERVISOR_PID) && !r.alive.has(SUPERVISOR_PID)),
    ).toBe(true);
    expect(existsSync(r.sb.credentials)).toBe(false);
    expect(existsSync(r.sb.binding)).toBe(false);
    expect(readTunnelState(r.sb.home)).toBeUndefined();
  } finally {
    r.sb.close();
  }
}, 10_000);

test("a stale ready state from a previous supervisor is refused when that supervisor cannot be stopped", async () => {
  const proc = fakeProcess();
  const probe = rig({ process: proc.port });
  const r = probe.rig;
  writeTunnelStateFile(r.sb.home, {
    schema: 1,
    pid: SUPERVISOR_PID,
    transport: "ssh",
    state: "ready",
    servePort: 8787,
    origin: "http://127.0.0.1:18787",
    localPort: 18787,
    updatedAt: new Date().toISOString(),
    startedAt: FAKE_STARTED_AT,
    command: FAKE_COMMAND,
    owner: ownerFor(r.sb),
  });
  const handoff = fakeHandoff(r.sb, { writeState: false });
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
    readStdin: () => Promise.resolve(`${TOKEN}\n`),
    readTokenFile: () => TOKEN,
    healthCheck: () => Promise.resolve(true),
    pickPort: () => Promise.resolve(18787),
    processAlive: (pid) => r.alive.has(pid),
    processIdentity: () => ({
      startedAt: FAKE_STARTED_AT,
      command: FAKE_COMMAND,
    }),
    killProcess: (pid) => {
      r.killed.push(pid);
    },
    process: proc.port,
    handoff,
    readyTimeoutMs: 2_000,
  });
  try {
    const failed = await failure(() =>
      service.remoteConnect({
        url: "ssh://user@serve.example.test",
        project: PROJECT,
        tokenStdin: true,
      }),
    );
    expect(failed.error.code).toBe("UNAVAILABLE");
    expect(handoff.calls).toHaveLength(0);
    expect(existsSync(r.sb.binding)).toBe(false);
    expect(existsSync(r.sb.credentials)).toBe(false);
  } finally {
    r.sb.close();
  }
}, 10_000);

test("reconnecting an SSH tunnel on a new local port replaces the binding and leaves one supervisor", async () => {
  const proc = fakeProcess();
  const probe = rig({ process: proc.port });
  const r = probe.rig;
  const handoff = fakeHandoff(r.sb, { alive: r.alive });
  const ports = [18787, 18788];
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
    readStdin: () => Promise.resolve(`${TOKEN}\n`),
    readTokenFile: () => TOKEN,
    healthCheck: () => Promise.resolve(true),
    pickPort: () => Promise.resolve(ports.shift() ?? 18788),
    processAlive: (pid) => r.alive.has(pid),
    processIdentity: () => ({
      startedAt: FAKE_STARTED_AT,
      command: FAKE_COMMAND,
    }),
    killProcess: (pid) => {
      r.killed.push(pid);
      r.alive.delete(pid);
    },
    process: proc.port,
    handoff,
  });
  try {
    const first = await service.remoteConnect({
      url: "ssh://user@serve.example.test",
      project: PROJECT,
      tokenStdin: true,
    });
    expect(first.origin).toBe("http://127.0.0.1:18787");
    const second = await service.remoteConnect({
      url: "ssh://user@serve.example.test",
      tokenStdin: true,
    });
    expect(second.origin).toBe("http://127.0.0.1:18788");
    expect(handoff.calls).toHaveLength(2);
    expect(r.killed).toContain(SUPERVISOR_PID);
    expect(r.alive.has(SUPERVISOR_PID + 1)).toBe(true);
    expect(readTunnelState(r.sb.home)?.pid).toBe(SUPERVISOR_PID + 1);
    const third = await service.remoteConnect({
      url: "ssh://user@serve.example.test",
      tokenStdin: true,
    });
    expect(third.supervisorPid).toBe(SUPERVISOR_PID + 1);
    expect(handoff.calls).toHaveLength(2);
    const binding = JSON.parse(readFileSync(r.sb.binding, "utf8")) as Record<
      string,
      unknown
    >;
    expect(binding.origin).toBe("http://127.0.0.1:18788");
    expect(binding.project).toBe(PROJECT);
    const store = credentialStore(openCloudFiles(r.sb.home));
    expect(
      store.lookup(
        {
          origin: "http://127.0.0.1:18788",
          identity: PROJECT_ID,
          project: PROJECT,
        },
        r.clk.now(),
      )?.token,
    ).toBe(TOKEN);
    expect(
      store.lookup(
        {
          origin: "http://127.0.0.1:18787",
          identity: PROJECT_ID,
          project: PROJECT,
        },
        r.clk.now(),
      ),
    ).toBeUndefined();
    expect(await service.remoteStatus({})).toMatchObject({
      status: "connected",
      origin: "http://127.0.0.1:18788",
      transport: "ssh",
    });
  } finally {
    r.sb.close();
  }
}, 10_000);

test("a failed SSH reconnect keeps the prior binding and supervisor intact", async () => {
  const proc = fakeProcess();
  const probe = rig({ process: proc.port });
  const r = probe.rig;
  const firstPid = SUPERVISOR_PID;
  const secondPid = SUPERVISOR_PID + 1;
  const handoff = fakeHandoff(r.sb, {
    pidSequence: [firstPid, secondPid],
    alive: r.alive,
  });
  const ports = [18787, 18788];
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
    readStdin: () => Promise.resolve(`${TOKEN}\n`),
    readTokenFile: () => TOKEN,
    healthCheck: (origin) => {
      r.healthCalls.push(origin);
      return Promise.resolve(origin !== "http://127.0.0.1:18788");
    },
    pickPort: () => Promise.resolve(ports.shift() ?? 18788),
    processAlive: (pid) => r.alive.has(pid),
    processIdentity: () => ({
      startedAt: FAKE_STARTED_AT,
      command: FAKE_COMMAND,
    }),
    killProcess: (pid) => {
      r.killed.push(pid);
      r.alive.delete(pid);
    },
    process: proc.port,
    handoff,
  });
  try {
    await service.remoteConnect({
      url: "ssh://user@serve.example.test",
      project: PROJECT,
      tokenStdin: true,
    });
    const failed = await failure(() =>
      service.remoteConnect({
        url: "ssh://user@serve.example.test",
        tokenStdin: true,
      }),
    );
    expect(failed.error.code).toBe("UNAVAILABLE");
    expect(r.alive.has(firstPid)).toBe(true);
    expect(r.alive.has(secondPid)).toBe(false);
    expect(r.killed).toEqual([secondPid]);
    expect(readTunnelState(r.sb.home)?.pid).toBe(firstPid);
    const binding = JSON.parse(readFileSync(r.sb.binding, "utf8")) as Record<
      string,
      unknown
    >;
    expect(binding.origin).toBe("http://127.0.0.1:18787");
    const store = credentialStore(openCloudFiles(r.sb.home));
    expect(
      store.lookup(
        {
          origin: "http://127.0.0.1:18787",
          identity: PROJECT_ID,
          project: PROJECT,
        },
        r.clk.now(),
      )?.token,
    ).toBe(TOKEN);
    expect(
      store.lookup(
        {
          origin: "http://127.0.0.1:18788",
          identity: PROJECT_ID,
          project: PROJECT,
        },
        r.clk.now(),
      ),
    ).toBeUndefined();
  } finally {
    r.sb.close();
  }
}, 10_000);

test("a failed reconnect never restores the prior tunnel record over a successor's record", async () => {
  const proc = fakeProcess();
  const probe = rig({ process: proc.port });
  const r = probe.rig;
  const firstPid = SUPERVISOR_PID;
  const secondPid = SUPERVISOR_PID + 1;
  const successorPid = SUPERVISOR_PID + 100;
  const ports = [18787, 18788];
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
    readStdin: () => Promise.resolve(`${TOKEN}\n`),
    readTokenFile: () => TOKEN,
    healthCheck: (origin) =>
      Promise.resolve(origin !== "http://127.0.0.1:18788"),
    pickPort: () => Promise.resolve(ports.shift() ?? 18788),
    processAlive: (pid) => r.alive.has(pid),
    processIdentity: () => ({
      startedAt: FAKE_STARTED_AT,
      command: FAKE_COMMAND,
    }),
    killProcess: (pid) => {
      r.killed.push(pid);
      r.alive.delete(pid);
      if (pid === secondPid)
        writeTunnelStateFile(r.sb.home, {
          schema: 1,
          pid: successorPid,
          transport: "ssh",
          state: "ready",
          servePort: 8787,
          origin: "http://127.0.0.1:18789",
          localPort: 18789,
          updatedAt: new Date().toISOString(),
          startedAt: "successor-start-time",
          command: FAKE_COMMAND,
        });
    },
    process: proc.port,
    handoff: fakeHandoff(r.sb, {
      pidSequence: [firstPid, secondPid],
      alive: r.alive,
    }),
  });
  try {
    await service.remoteConnect({
      url: "ssh://user@serve.example.test",
      project: PROJECT,
      tokenStdin: true,
    });
    await failure(() =>
      service.remoteConnect({
        url: "ssh://user@serve.example.test",
        tokenStdin: true,
      }),
    );
    expect(r.killed).toEqual([secondPid]);
    expect(r.alive.has(firstPid)).toBe(true);
    expect(readTunnelState(r.sb.home)?.pid).toBe(successorPid);
  } finally {
    r.sb.close();
  }
}, 10_000);

test("reconnecting a cloudflared tunnel records the rotated quick-tunnel URL in the binding and credential", async () => {
  const proc = fakeProcess();
  const probe = rig({ process: proc.port });
  const r = probe.rig;
  let rotated = "https://first-unit.trycloudflare.com";
  const handoff = fakeHandoff(r.sb, {
    cloudflaredOrigin: rotated,
    alive: r.alive,
  });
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
    readStdin: () => Promise.resolve(`${TOKEN}\n`),
    readTokenFile: () => TOKEN,
    healthCheck: () => Promise.resolve(true),
    pickPort: () => Promise.resolve(18787),
    processAlive: (pid) => r.alive.has(pid),
    processIdentity: () => ({
      startedAt: FAKE_STARTED_AT,
      command: FAKE_COMMAND,
    }),
    killProcess: (pid) => {
      r.killed.push(pid);
      r.alive.delete(pid);
    },
    process: proc.port,
    handoff,
  });
  try {
    const first = await service.remoteConnect({
      url: "cloudflared://8787",
      project: PROJECT,
      tokenStdin: true,
    });
    expect(first.origin).toBe("https://first-unit.trycloudflare.com");
    rotated = "https://second-unit.trycloudflare.com";
    const rotatingHandoff = fakeHandoff(r.sb, {
      pid: SUPERVISOR_PID + 1,
      cloudflaredOrigin: rotated,
      alive: r.alive,
    });
    void handoff;
    const reconnect = createCloudLogin({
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
      readStdin: () => Promise.resolve(`${TOKEN}\n`),
      readTokenFile: () => TOKEN,
      healthCheck: () => Promise.resolve(true),
      pickPort: () => Promise.resolve(18787),
      processAlive: (pid) => r.alive.has(pid),
      processIdentity: () => ({
        startedAt: FAKE_STARTED_AT,
        command: FAKE_COMMAND,
      }),
      killProcess: (pid) => {
        r.killed.push(pid);
        r.alive.delete(pid);
      },
      process: proc.port,
      handoff: rotatingHandoff,
    });
    const second = await reconnect.remoteConnect({
      url: "cloudflared://8787",
      tokenStdin: true,
    });
    expect(second.origin).toBe("https://second-unit.trycloudflare.com");
    const binding = JSON.parse(readFileSync(r.sb.binding, "utf8")) as Record<
      string,
      unknown
    >;
    expect(binding.origin).toBe("https://second-unit.trycloudflare.com");
    const store = credentialStore(openCloudFiles(r.sb.home));
    expect(
      store.lookup(
        {
          origin: "https://second-unit.trycloudflare.com",
          identity: PROJECT_ID,
          project: PROJECT,
        },
        r.clk.now(),
      )?.token,
    ).toBe(TOKEN);
    expect(
      store.lookup(
        {
          origin: "https://first-unit.trycloudflare.com",
          identity: PROJECT_ID,
          project: PROJECT,
        },
        r.clk.now(),
      ),
    ).toBeUndefined();
    expect(await reconnect.remoteStatus({})).toMatchObject({
      status: "connected",
      origin: "https://second-unit.trycloudflare.com",
      transport: "cloudflared",
    });
  } finally {
    r.sb.close();
  }
}, 10_000);

test("status marks the tunnel degraded when the supervisor reports a rotated origin the binding does not hold", async () => {
  const proc = fakeProcess();
  const probe = rig({ process: proc.port });
  const r = probe.rig;
  const handoff = fakeHandoff(r.sb, {
    cloudflaredOrigin: "https://first-unit.trycloudflare.com",
  });
  try {
    const svc = createCloudLogin({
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
      readStdin: () => Promise.resolve(`${TOKEN}\n`),
      readTokenFile: () => TOKEN,
      healthCheck: () => Promise.resolve(true),
      pickPort: () => Promise.resolve(18787),
      processAlive: (pid) => r.alive.has(pid),
      processIdentity: () => ({
        startedAt: FAKE_STARTED_AT,
        command: FAKE_COMMAND,
      }),
      killProcess: (pid) => {
        r.killed.push(pid);
        r.alive.delete(pid);
      },
      process: proc.port,
      handoff,
    });
    await svc.remoteConnect({
      url: "cloudflared://8787",
      project: PROJECT,
      tokenStdin: true,
    });
    writeTunnelStateFile(r.sb.home, {
      schema: 1,
      pid: SUPERVISOR_PID,
      transport: "cloudflared",
      state: "ready",
      servePort: 8787,
      origin: "https://rotated-unit.trycloudflare.com",
      updatedAt: new Date().toISOString(),
      startedAt: FAKE_STARTED_AT,
      command: FAKE_COMMAND,
      owner: ownerFor(r.sb),
    });
    const status = await svc.remoteStatus({});
    expect(status).toMatchObject({
      status: "connected",
      origin: "https://first-unit.trycloudflare.com",
      tunnelState: "degraded",
    });
  } finally {
    r.sb.close();
  }
}, 10_000);

test("disconnect does not kill a pid whose recorded start time no longer matches", async () => {
  const { rig: r, service } = rig();
  try {
    await service.remoteConnect({
      url: LAN_ORIGIN,
      project: PROJECT,
      tokenStdin: true,
    });
    writeTunnelStateFile(r.sb.home, {
      schema: 1,
      pid: SUPERVISOR_PID,
      transport: "ssh",
      state: "ready",
      servePort: 8787,
      origin: "http://127.0.0.1:18787",
      updatedAt: new Date().toISOString(),
      startedAt: "stale-start-time",
      command: FAKE_COMMAND,
      owner: ownerFor(r.sb),
    });
    const guarded = createCloudLogin({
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
      readStdin: () => Promise.resolve(`${TOKEN}\n`),
      readTokenFile: () => TOKEN,
      healthCheck: () => Promise.resolve(true),
      processAlive: (pid) => r.alive.has(pid),
      processIdentity: () => ({
        startedAt: "current-start-time",
        command: FAKE_COMMAND,
      }),
      killProcess: (pid) => {
        r.killed.push(pid);
        r.alive.delete(pid);
      },
    });
    const gone = await guarded.remoteDisconnect({});
    expect(gone.tunnelStopped).toBe(false);
    expect(r.killed).toEqual([]);
    expect(r.alive.has(SUPERVISOR_PID)).toBe(true);
    expect(readTunnelState(r.sb.home)?.pid).toBe(SUPERVISOR_PID);
    expect(existsSync(r.sb.binding)).toBe(false);
    expect(
      credentialStore(openCloudFiles(r.sb.home)).lookup(
        { origin: LAN_ORIGIN, identity: PROJECT_ID, project: PROJECT },
        r.clk.now(),
      ),
    ).toBeUndefined();
  } finally {
    r.sb.close();
  }
}, 10_000);

test("disconnect never deletes a newer tunnel state file while stopping the recorded supervisor", async () => {
  const { rig: r, service } = rig();
  try {
    await service.remoteConnect({
      url: LAN_ORIGIN,
      project: PROJECT,
      tokenStdin: true,
    });
    writeTunnelStateFile(r.sb.home, {
      schema: 1,
      pid: SUPERVISOR_PID,
      transport: "ssh",
      state: "ready",
      servePort: 8787,
      origin: "http://127.0.0.1:18787",
      updatedAt: new Date().toISOString(),
      startedAt: FAKE_STARTED_AT,
      command: FAKE_COMMAND,
      owner: ownerFor(r.sb),
    });
    const replacementPid = SUPERVISOR_PID + 100;
    const racing = createCloudLogin({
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
      readStdin: () => Promise.resolve(`${TOKEN}\n`),
      readTokenFile: () => TOKEN,
      healthCheck: () => Promise.resolve(true),
      processAlive: (pid) => r.alive.has(pid),
      processIdentity: () => ({
        startedAt: FAKE_STARTED_AT,
        command: FAKE_COMMAND,
      }),
      killProcess: (pid) => {
        r.killed.push(pid);
        r.alive.delete(pid);
        writeTunnelStateFile(r.sb.home, {
          schema: 1,
          pid: replacementPid,
          transport: "ssh",
          state: "ready",
          servePort: 8787,
          origin: "http://127.0.0.1:18788",
          updatedAt: new Date().toISOString(),
          startedAt: "replacement-start-time",
          command: FAKE_COMMAND,
        });
      },
    });
    const gone = await racing.remoteDisconnect({});
    expect(gone.tunnelStopped).toBe(true);
    expect(r.killed).toEqual([SUPERVISOR_PID]);
    expect(readTunnelState(r.sb.home)?.pid).toBe(replacementPid);
    expect(existsSync(r.sb.binding)).toBe(false);
  } finally {
    r.sb.close();
  }
}, 10_000);

test("disconnect removes a credential left without a binding", async () => {
  const { rig: r, service } = rig();
  try {
    const store = credentialStore(openCloudFiles(r.sb.home));
    await store.save({
      origin: LAN_ORIGIN,
      identity: PROJECT_ID,
      project: PROJECT,
      localDevice: "dev-1",
      id: "0123456789abcdef",
      token: TOKEN,
      device: "dev-1",
      expiresAt: new Date(r.clk.now() + 86_400_000).toISOString(),
    });
    expect(existsSync(r.sb.binding)).toBe(false);
    const gone = await service.remoteDisconnect({});
    expect(gone.status).toBe("not-connected");
    expect(
      store.lookup(
        { origin: LAN_ORIGIN, identity: PROJECT_ID, project: PROJECT },
        r.clk.now(),
      ),
    ).toBeUndefined();
  } finally {
    r.sb.close();
  }
}, 10_000);

test("disconnect without an identity never opens the credential store", async () => {
  const sb = sandbox({ manifest: false });
  try {
    const service = createCloudLogin({
      root: sb.root,
      home: undefined,
      deviceRoot: sb.deviceRoot,
      env: { FORGE_DEVICE_ID: "dev-1", FORGE_NO_BROWSER: "1" },
      signal: new AbortController().signal,
      now: clock().now,
      wait: () => Promise.resolve(),
    });
    expect(await service.remoteDisconnect({})).toMatchObject({
      status: "not-connected",
      tunnelStopped: false,
    });
  } finally {
    sb.close();
  }
}, 10_000);

test("disconnect aborts when the binding changes while the tunnel stops", async () => {
  const { rig: r, service } = rig();
  try {
    await service.remoteConnect({
      url: LAN_ORIGIN,
      project: PROJECT,
      tokenStdin: true,
    });
    writeTunnelStateFile(r.sb.home, {
      schema: 1,
      pid: SUPERVISOR_PID,
      transport: "ssh",
      state: "ready",
      servePort: 8787,
      origin: "http://127.0.0.1:18787",
      updatedAt: new Date().toISOString(),
      startedAt: FAKE_STARTED_AT,
      command: FAKE_COMMAND,
      owner: ownerFor(r.sb),
    });
    const rewritten = "http://192.168.1.99:8787";
    const racing = createCloudLogin({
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
      readStdin: () => Promise.resolve(`${TOKEN}\n`),
      readTokenFile: () => TOKEN,
      healthCheck: () => Promise.resolve(true),
      processAlive: (pid) => r.alive.has(pid),
      processIdentity: () => ({
        startedAt: FAKE_STARTED_AT,
        command: FAKE_COMMAND,
      }),
      killProcess: (pid) => {
        r.killed.push(pid);
        r.alive.delete(pid);
        writeFileSync(
          r.sb.binding,
          `${JSON.stringify(
            {
              schema: 1,
              identity: PROJECT_ID,
              origin: rewritten,
              project: PROJECT,
            },
            null,
            2,
          )}\n`,
        );
      },
    });
    const failed = await failure(() => racing.remoteDisconnect({}));
    expect(failed.error.code).toBe("INPUT_CONFLICT");
    const binding = JSON.parse(readFileSync(r.sb.binding, "utf8")) as Record<
      string,
      unknown
    >;
    expect(binding.origin).toBe(rewritten);
    expect(
      credentialStore(openCloudFiles(r.sb.home)).lookup(
        { origin: LAN_ORIGIN, identity: PROJECT_ID, project: PROJECT },
        r.clk.now(),
      )?.token,
    ).toBe(TOKEN);
  } finally {
    r.sb.close();
  }
}, 10_000);

test("tunnelEnvironment reads Windows Path case-insensitively on win32 only", () => {
  const config: TunnelConfig = {
    transport: "ssh",
    destination: "user@serve.example.test",
    sshPort: 22,
    localPort: 18787,
    servePort: 8787,
    home: "/fake/home",
    cwd: "/fake/root",
  };
  const env = tunnelEnvironment(
    config,
    {
      Path: "C:\\Windows\\System32",
      pathext: ".EXE",
      systemroot: "C:\\Windows",
    },
    "win32",
  );
  expect(env.PATH).toBe("C:\\Windows\\System32");
  expect(env.PATHEXT).toBe(".EXE");
  expect(env.SystemRoot).toBe("C:\\Windows");
  expect(
    tunnelEnvironment(config, { Path: "/usr/bin" }, "linux").PATH,
  ).toBeUndefined();
  expect(tunnelEnvironment(config, { PATH: "/usr/bin" }, "linux").PATH).toBe(
    "/usr/bin",
  );
}, 10_000);

test("an SSH url with an IPv6 host keeps single brackets in the tunnel destination", async () => {
  const { rig: r } = rig();
  try {
    const deps = {
      root: r.sb.root,
      home: r.sb.home,
      deviceRoot: r.sb.deviceRoot,
      env: {},
      signal: new AbortController().signal,
    };
    const resolved = await resolveRemote(
      "ssh://user@[fd00::1]:2222",
      { localPort: 18787 },
      deps,
    );
    expect(resolved.tunnel?.destination).toBe("user@[fd00::1]");
    expect(resolved.tunnel?.sshPort).toBe(2222);
  } finally {
    r.sb.close();
  }
}, 10_000);

test("tunnel readiness rejects a wrong pid, a mismatched launched start time and a dead launched pid before a valid record", async () => {
  const proc = fakeProcess();
  const probe = rig({ process: proc.port });
  const r = probe.rig;
  const launchedPid = SUPERVISOR_PID + 10;
  const wrongPid = SUPERVISOR_PID + 20;
  const handoff = fakeHandoff(r.sb, {
    pid: launchedPid,
    writeState: false,
    alive: r.alive,
  });
  let waits = 0;
  const stateFor = (
    pid: number,
    updatedAt: string,
    startedAt = FAKE_STARTED_AT,
  ) => ({
    schema: 1 as const,
    pid,
    transport: "ssh",
    state: "ready",
    servePort: 8787,
    origin: "http://127.0.0.1:18787",
    localPort: 18787,
    updatedAt,
    startedAt,
    command: FAKE_COMMAND,
  });
  const service = createCloudLogin({
    root: r.sb.root,
    home: r.sb.home,
    deviceRoot: r.sb.deviceRoot,
    env: { FORGE_DEVICE_ID: "dev-1", FORGE_NO_BROWSER: "1" },
    signal: new AbortController().signal,
    now: r.clk.now,
    wait: (ms) => {
      waits += 1;
      if (waits === 1)
        writeTunnelStateFile(
          r.sb.home,
          stateFor(wrongPid, "2026-01-01T00:00:01.000Z"),
        );
      if (waits === 2)
        writeTunnelStateFile(
          r.sb.home,
          stateFor(
            launchedPid,
            "2026-01-01T00:00:02.000Z",
            "mismatched-start-time",
          ),
        );
      if (waits === 3) {
        r.alive.delete(launchedPid);
        writeTunnelStateFile(
          r.sb.home,
          stateFor(launchedPid, "2026-01-01T00:00:03.000Z"),
        );
      }
      if (waits === 4) {
        r.alive.add(launchedPid);
        writeTunnelStateFile(
          r.sb.home,
          stateFor(launchedPid, "2026-01-01T00:00:04.000Z"),
        );
      }
      r.clk.advance(ms);
      return Promise.resolve();
    },
    readStdin: () => Promise.resolve(`${TOKEN}\n`),
    readTokenFile: () => TOKEN,
    healthCheck: () => Promise.resolve(true),
    pickPort: () => Promise.resolve(18787),
    processAlive: (pid) => r.alive.has(pid),
    processIdentity: (pid) =>
      pid === launchedPid
        ? { startedAt: FAKE_STARTED_AT, command: FAKE_COMMAND }
        : { startedAt: `other-start-${pid}`, command: "other-process" },
    killProcess: (pid) => {
      r.killed.push(pid);
      r.alive.delete(pid);
    },
    process: proc.port,
    handoff,
    readyTimeoutMs: 2_000,
  });
  try {
    const connected = await service.remoteConnect({
      url: "ssh://user@serve.example.test",
      project: PROJECT,
      tokenStdin: true,
    });
    expect(connected.supervisorPid).toBe(launchedPid);
    expect(readTunnelState(r.sb.home)?.pid).toBe(launchedPid);
    expect(waits).toBeGreaterThanOrEqual(4);
  } finally {
    r.sb.close();
  }
}, 10_000);

test("the tunnel supervisor does not mark ready when the child exits while a squatter answers the health check", async () => {
  const controller = new AbortController();
  const states: string[] = [];
  let virtualNow = 0;
  const port: ProcessPort = {
    capability: "forge.process/v1",
    resolve: () => ({ kind: "resolved", path: "/fake/bin/ssh" }),
    run: () => Promise.resolve(result("", 1)),
  };
  await runTunnelSupervisor(
    {
      transport: "ssh",
      destination: "user@serve.example.test",
      sshPort: 22,
      localPort: 18787,
      servePort: 8787,
      home: "/fake/home",
      cwd: "/fake/root",
    },
    {
      process: port,
      env: {},
      cwd: "/fake/root",
      healthCheck: () => Promise.resolve(true),
      wait: (ms) => {
        virtualNow += ms;
        controller.abort();
        return Promise.resolve();
      },
      now: () => virtualNow,
      writeState: (state) => {
        states.push(state.state);
      },
      signal: controller.signal,
    },
  );
  expect(states).toEqual(["starting", "backoff", "stopped"]);
}, 10_000);

test("an SSH connect whose supervisor never writes state still kills the launched pid on timeout", async () => {
  const proc = fakeProcess();
  const probe = rig({ process: proc.port });
  const r = probe.rig;
  const handoff = fakeHandoff(r.sb, { writeState: false, alive: r.alive });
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
    readStdin: () => Promise.resolve(`${TOKEN}\n`),
    readTokenFile: () => TOKEN,
    healthCheck: () => Promise.resolve(true),
    pickPort: () => Promise.resolve(18787),
    processAlive: (pid) => r.alive.has(pid),
    processIdentity: () => ({
      startedAt: FAKE_STARTED_AT,
      command: FAKE_COMMAND,
    }),
    killProcess: (pid) => {
      r.killed.push(pid);
      r.alive.delete(pid);
    },
    process: proc.port,
    handoff,
    readyTimeoutMs: 2_000,
  });
  try {
    const failed = await failure(() =>
      service.remoteConnect({
        url: "ssh://user@serve.example.test",
        project: PROJECT,
        tokenStdin: true,
      }),
    );
    expect(failed.error.code).toBe("UNAVAILABLE");
    expect(handoff.calls).toHaveLength(1);
    expect(r.killed).toEqual([SUPERVISOR_PID]);
    expect(r.alive.has(SUPERVISOR_PID)).toBe(false);
    expect(existsSync(r.sb.binding)).toBe(false);
    expect(existsSync(r.sb.credentials)).toBe(false);
  } finally {
    r.sb.close();
  }
}, 10_000);

test("cleanup never kills a launched pid whose start time no longer matches the spawn identity", async () => {
  const proc = fakeProcess();
  const probe = rig({ process: proc.port });
  const r = probe.rig;
  const handoff = fakeHandoff(r.sb, { writeState: false, alive: r.alive });
  let currentStart = "spawn-start-time";
  const service = createCloudLogin({
    root: r.sb.root,
    home: r.sb.home,
    deviceRoot: r.sb.deviceRoot,
    env: { FORGE_DEVICE_ID: "dev-1", FORGE_NO_BROWSER: "1" },
    signal: new AbortController().signal,
    now: r.clk.now,
    wait: (ms) => {
      currentStart = "reused-start-time";
      r.clk.advance(ms);
      return Promise.resolve();
    },
    readStdin: () => Promise.resolve(`${TOKEN}\n`),
    readTokenFile: () => TOKEN,
    healthCheck: () => Promise.resolve(true),
    pickPort: () => Promise.resolve(18787),
    processAlive: (pid) => r.alive.has(pid),
    processIdentity: () => ({
      startedAt: currentStart,
      command: FAKE_COMMAND,
    }),
    killProcess: (pid) => {
      r.killed.push(pid);
      r.alive.delete(pid);
    },
    process: proc.port,
    handoff,
    readyTimeoutMs: 2_000,
  });
  try {
    const failed = await failure(() =>
      service.remoteConnect({
        url: "ssh://user@serve.example.test",
        project: PROJECT,
        tokenStdin: true,
      }),
    );
    expect(failed.error.code).toBe("UNAVAILABLE");
    expect(failed.error.message).toContain("could not be confirmed stopped");
    expect(r.killed).toEqual([]);
    expect(r.alive.has(SUPERVISOR_PID)).toBe(true);
    expect(existsSync(r.sb.binding)).toBe(false);
  } finally {
    r.sb.close();
  }
}, 10_000);

test("the tunnel process refuses to run invisibly when its first state write fails", async () => {
  const { rig: r } = rig();
  try {
    const homeFile = join(r.sb.root, "home-is-a-file");
    writeFileSync(homeFile, "not a directory");
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 750);
    const env = {
      [REMOTE_TUNNEL_ENV]: JSON.stringify({
        schema: 1,
        transport: "ssh",
        destination: "user@127.0.0.1",
        sshPort: 22,
        localPort: 18787,
        servePort: 8787,
        home: homeFile,
        cwd: r.sb.root,
      }),
    };
    await expect(
      runRemoteTunnelProcess(env, controller.signal),
    ).rejects.toThrow();
  } finally {
    r.sb.close();
  }
}, 10_000);

test("a token in a wrong-typed connect field is never quoted and the block schema carries no types", async () => {
  const { rig: r, service } = rig();
  try {
    const schema = JSON.parse(
      readFileSync(
        resolve(
          import.meta.dirname,
          "../../src/blocks/cloud/schemas/remote-connect-input.json",
        ),
        "utf8",
      ),
    ) as { properties: Record<string, Record<string, unknown>> };
    for (const property of Object.values(schema.properties))
      expect(Object.hasOwn(property, "type")).toBe(false);
    const input: unknown = {
      url: LAN_ORIGIN,
      project: PROJECT,
      tokenStdin: true,
      servePort: TOKEN,
    };
    const failed = await failure(() => service.remoteConnect(input));
    expect(failed.error.code).toBe("INPUT_INVALID");
    expectNoToken(JSON.stringify(failed.error));
    const coerced = await service.remoteConnect({
      url: LAN_ORIGIN,
      project: PROJECT,
      tokenStdin: true,
      servePort: "8787",
    });
    expect(coerced.origin).toBe(LAN_ORIGIN);
  } finally {
    r.sb.close();
  }
}, 10_000);
