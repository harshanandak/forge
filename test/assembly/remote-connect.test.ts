import { expect, setDefaultTimeout, test } from "bun:test";
import { createServer } from "node:http";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createCloudHttp } from "../../src/adapters/http/index.ts";
import { validateRemoteOrigin } from "../../src/adapters/http/origin.ts";
import {
  createCloudLogin,
  type CloudLoginDeps,
} from "../../src/assembly/cloud-login.ts";
import {
  credentialStore,
  LOCAL_BINDING_PATH,
  openCloudFiles,
  readRemovableBinding,
  removeBinding,
} from "../../src/assembly/cloud-profile.ts";
import { cloudBinding } from "../../src/assembly/cloud-binding.ts";
import {
  checkoutTunnelFiles,
  cloudflaredTunnelArgs,
  defaultRemoteHealthCheck,
  readTunnelState,
  resolveRemote,
  runRemoteTunnelProcess,
  runTunnelSupervisor,
  sshTunnelArgs,
  tunnelEnvironment,
  writeTunnelStateFile,
  REMOTE_TUNNEL_ENV,
  type TunnelConfig,
} from "../../src/assembly/remote-connect.ts";
import { resolveCredential } from "../../src/assembly/cloud-credential.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import type { ProcessPort, ProcessResult } from "../../src/ports/process.ts";
import type { ForgeHandleStore } from "../../src/ports/secret-provider.ts";
import {
  clock,
  json,
  PROJECT,
  PROJECT_ID,
  readEmptyProject,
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
    readonly cloudflaredOrigin?: string;
    readonly writeState?: boolean;
    readonly startedAt?: string;
    readonly alive?: Set<number>;
  } = {},
): FakeHandoff {
  const calls: FakeHandoff["calls"] = [];
  return {
    calls,
    start: (_executable, argv, options2) => {
      calls.push({ argv: [...argv], env: options2.env });
      const pid = (options.pid ?? SUPERVISOR_PID) + calls.length - 1;
      options2.onStarted?.(pid);
      if (options.writeState === false) return Promise.resolve();
      options.alive?.add(pid);
      const config = JSON.parse(options2.env[REMOTE_TUNNEL_ENV] ?? "{}") as {
        transport?: string;
        localPort?: number;
        servePort?: number;
        stateFile: string;
      };
      writeTunnelStateFile(sb.home, config.stateFile, {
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
        updatedAt: new Date().toISOString(),
        startedAt: options.startedAt ?? FAKE_STARTED_AT,
        command: FAKE_COMMAND,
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
  readonly handles: ForgeHandleStore;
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
  const values = new Map<string, string>();
  const handles: ForgeHandleStore = {
    backend: "memory",
    get: (name) => Promise.resolve(values.get(name)),
    set: (name, value) => {
      values.set(name, value);
      return Promise.resolve(true);
    },
    delete: (name) => {
      values.delete(name);
      return Promise.resolve(true);
    },
  };
  const service = createCloudLogin({
    fetch: readEmptyProject,
    root: sb.root,
    home: sb.home,
    deviceRoot: sb.deviceRoot,
    handles,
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
    rig: { sb, clk, lines, healthCalls, killed, tokenPaths, alive, handles },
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
    expect(existsSync(r.sb.binding)).toBe(false);
    const binding = JSON.parse(
      readFileSync(r.sb.localBinding, "utf8"),
    ) as Record<string, unknown>;
    expect(binding).toEqual({
      schema: 1,
      identity: PROJECT_ID,
      origin: LAN_ORIGIN,
      project: PROJECT,
    });
    const store = credentialStore(openCloudFiles(r.sb.home), {
      handles: r.handles,
    });
    const found = await resolveCredential(
      store,
      { origin: LAN_ORIGIN, identity: PROJECT_ID, project: PROJECT },
      r.clk.now(),
    );
    expect(found.token).toBe(TOKEN);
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
      status: "configured",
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
    expect(existsSync(r.sb.localBinding)).toBe(false);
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
    fetch: readEmptyProject,
    root: r.sb.root,
    home: r.sb.home,
    deviceRoot: r.sb.deviceRoot,
    handles: r.handles,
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
    expect(
      readTunnelState(r.sb.home, checkoutTunnelFiles(r.sb.root)[0])?.state,
    ).toBe("ready");
    const status = await service.remoteStatus({});
    expect(status).toMatchObject({
      status: "configured",
      origin: "http://127.0.0.1:18787",
      transport: "ssh",
      supervisorPid: SUPERVISOR_PID,
      tunnelState: "ready",
    });
    const gone = await service.remoteDisconnect({});
    expect(gone.tunnelStopped).toBe(true);
    expect(r.killed).toEqual([SUPERVISOR_PID]);
    expect(
      readTunnelState(r.sb.home, checkoutTunnelFiles(r.sb.root)[0]),
    ).toBeUndefined();
  } finally {
    r.sb.close();
  }
}, 10_000);

for (const code of ["AUTH_INVALID", "AUTH_EXPIRED", "AUTH_REVOKED"])
  test(`an SSH connect whose token the server refuses with ${code} stops its tunnel and saves nothing`, async () => {
    const sent: string[] = [];
    const tunnel: { handoff?: FakeHandoff } = {};
    const { rig: r, service } = rig({
      process: fakeProcess().port,
      handoff: { start: (...args) => tunnel.handoff!.start(...args) },
      fetch: (url) => {
        sent.push(url);
        return Promise.resolve(
          json(
            {
              ok: false,
              status: "FAIL",
              error: { code, message: "refused", retry: "never" },
              warnings: [],
            },
            401,
          ),
        );
      },
    });
    tunnel.handoff = fakeHandoff(r.sb, { alive: r.alive });
    try {
      const refused = await failure(() =>
        service.remoteConnect({
          url: "ssh://user@serve.example.test",
          project: PROJECT,
          tokenStdin: true,
        }),
      );
      expect(refused.error.code).toBe(code);
      expect(refused.error.repair).toContain("Nothing was saved");
      expectNoToken(JSON.stringify(refused.error) + r.lines.join("\n"));
      expect(sent).toEqual([`http://127.0.0.1:18787/p/${PROJECT}/command`]);
      expect(r.killed).toEqual([SUPERVISOR_PID]);
      for (const file of checkoutTunnelFiles(r.sb.root))
        expect(readTunnelState(r.sb.home, file)).toBeUndefined();
      expect(existsSync(r.sb.localBinding)).toBe(false);
      expect(existsSync(r.sb.binding)).toBe(false);
      expect(
        existsSync(join(r.sb.home, ".forge", "cloud", "credentials.json")),
      ).toBe(false);
    } finally {
      r.sb.close();
    }
  });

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
    expect(existsSync(r.sb.localBinding)).toBe(false);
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
    fetch: readEmptyProject,
    root: r.sb.root,
    home: r.sb.home,
    deviceRoot: r.sb.deviceRoot,
    handles: r.handles,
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
    expect(existsSync(r.sb.localBinding)).toBe(false);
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
    const binding = JSON.parse(
      readFileSync(r.sb.localBinding, "utf8"),
    ) as Record<string, unknown>;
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
    expect(existsSync(r.sb.localBinding)).toBe(false);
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
    fetch: readEmptyProject,
    root: r.sb.root,
    home: r.sb.home,
    deviceRoot: r.sb.deviceRoot,
    handles: r.handles,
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
    expect(existsSync(r.sb.localBinding)).toBe(false);
    expect(
      readTunnelState(r.sb.home, checkoutTunnelFiles(r.sb.root)[0]),
    ).toBeUndefined();
  } finally {
    r.sb.close();
  }
}, 10_000);

test("the ready state of an earlier supervisor is never taken for the replacement, and that supervisor is left alone", async () => {
  const proc = fakeProcess();
  const probe = rig({ process: proc.port });
  const r = probe.rig;
  writeTunnelStateFile(r.sb.home, checkoutTunnelFiles(r.sb.root)[0], {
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
  });
  const handoff = fakeHandoff(r.sb, {
    pid: SUPERVISOR_PID + 1,
    writeState: false,
  });
  const service = createCloudLogin({
    fetch: readEmptyProject,
    root: r.sb.root,
    home: r.sb.home,
    deviceRoot: r.sb.deviceRoot,
    handles: r.handles,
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
    pickPort: () => Promise.resolve(18788),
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
    expect(handoff.calls).toHaveLength(1);
    expect(r.killed).toEqual([]);
    expect(
      readTunnelState(r.sb.home, checkoutTunnelFiles(r.sb.root)[0])?.pid,
    ).toBe(SUPERVISOR_PID);
    expect(existsSync(r.sb.localBinding)).toBe(false);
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
    fetch: readEmptyProject,
    root: r.sb.root,
    home: r.sb.home,
    deviceRoot: r.sb.deviceRoot,
    handles: r.handles,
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
    expect(r.killed).toEqual([SUPERVISOR_PID]);
    expect([...r.alive]).toEqual([SUPERVISOR_PID + 1]);
    expect(
      checkoutTunnelFiles(r.sb.root).map(
        (file) => readTunnelState(r.sb.home, file)?.pid,
      ),
    ).toEqual([undefined, SUPERVISOR_PID + 1]);
    const binding = JSON.parse(
      readFileSync(r.sb.localBinding, "utf8"),
    ) as Record<string, unknown>;
    expect(binding.origin).toBe("http://127.0.0.1:18788");
    expect(binding.project).toBe(PROJECT);
    const store = credentialStore(openCloudFiles(r.sb.home), {
      handles: r.handles,
    });
    expect(
      (
        await resolveCredential(
          store,
          {
            origin: "http://127.0.0.1:18788",
            identity: PROJECT_ID,
            project: PROJECT,
          },
          r.clk.now(),
        )
      ).token,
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
      status: "configured",
      origin: "http://127.0.0.1:18788",
      transport: "ssh",
    });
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
    fetch: readEmptyProject,
    root: r.sb.root,
    home: r.sb.home,
    deviceRoot: r.sb.deviceRoot,
    handles: r.handles,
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
      fetch: readEmptyProject,
      root: r.sb.root,
      home: r.sb.home,
      deviceRoot: r.sb.deviceRoot,
      handles: r.handles,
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
    const binding = JSON.parse(
      readFileSync(r.sb.localBinding, "utf8"),
    ) as Record<string, unknown>;
    expect(binding.origin).toBe("https://second-unit.trycloudflare.com");
    const store = credentialStore(openCloudFiles(r.sb.home), {
      handles: r.handles,
    });
    expect(
      (
        await resolveCredential(
          store,
          {
            origin: "https://second-unit.trycloudflare.com",
            identity: PROJECT_ID,
            project: PROJECT,
          },
          r.clk.now(),
        )
      ).token,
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
      status: "configured",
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
      fetch: readEmptyProject,
      root: r.sb.root,
      home: r.sb.home,
      deviceRoot: r.sb.deviceRoot,
      handles: r.handles,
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
    writeTunnelStateFile(r.sb.home, checkoutTunnelFiles(r.sb.root)[0], {
      schema: 1,
      pid: SUPERVISOR_PID,
      transport: "cloudflared",
      state: "ready",
      servePort: 8787,
      origin: "https://rotated-unit.trycloudflare.com",
      updatedAt: new Date().toISOString(),
      startedAt: FAKE_STARTED_AT,
      command: FAKE_COMMAND,
    });
    const status = await svc.remoteStatus({});
    expect(status).toMatchObject({
      status: "configured",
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
    writeTunnelStateFile(r.sb.home, checkoutTunnelFiles(r.sb.root)[0], {
      schema: 1,
      pid: SUPERVISOR_PID,
      transport: "ssh",
      state: "ready",
      servePort: 8787,
      origin: "http://127.0.0.1:18787",
      updatedAt: new Date().toISOString(),
      startedAt: "stale-start-time",
      command: FAKE_COMMAND,
    });
    const guarded = createCloudLogin({
      fetch: readEmptyProject,
      root: r.sb.root,
      home: r.sb.home,
      deviceRoot: r.sb.deviceRoot,
      handles: r.handles,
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
    expect(
      readTunnelState(r.sb.home, checkoutTunnelFiles(r.sb.root)[0]),
    ).toBeUndefined();
    expect(existsSync(r.sb.localBinding)).toBe(false);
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

test("only explicit logout removes a credential left without a binding", async () => {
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
    expect(existsSync(r.sb.localBinding)).toBe(false);
    const gone = await service.remoteDisconnect({});
    expect(gone.status).toBe("not-connected");
    expect(store.associations(PROJECT_ID)).toHaveLength(1);
    await service.logout({});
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

test("disconnect aborts when the binding changes while the tunnel stops", async () => {
  const { rig: r, service } = rig();
  try {
    await service.remoteConnect({
      url: LAN_ORIGIN,
      project: PROJECT,
      tokenStdin: true,
    });
    writeTunnelStateFile(r.sb.home, checkoutTunnelFiles(r.sb.root)[0], {
      schema: 1,
      pid: SUPERVISOR_PID,
      transport: "ssh",
      state: "ready",
      servePort: 8787,
      origin: "http://127.0.0.1:18787",
      updatedAt: new Date().toISOString(),
      startedAt: FAKE_STARTED_AT,
      command: FAKE_COMMAND,
    });
    const rewritten = "http://192.168.1.99:8787";
    const racing = createCloudLogin({
      fetch: readEmptyProject,
      root: r.sb.root,
      home: r.sb.home,
      deviceRoot: r.sb.deviceRoot,
      handles: r.handles,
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
          r.sb.localBinding,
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
    const binding = JSON.parse(
      readFileSync(r.sb.localBinding, "utf8"),
    ) as Record<string, unknown>;
    expect(binding.origin).toBe(rewritten);
    expect(
      (
        await resolveCredential(
          credentialStore(openCloudFiles(r.sb.home), {
            handles: r.handles,
          }),
          { origin: LAN_ORIGIN, identity: PROJECT_ID, project: PROJECT },
          r.clk.now(),
        )
      ).token,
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

test("Windows ssh tunnel env keeps ProgramData", () => {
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
      SystemRoot: "C:\\Windows",
      ProgramData: "C:\\ProgramData",
    },
    "win32",
  );
  expect(env.ProgramData).toBe("C:\\ProgramData");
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
      writeState: (state) => states.push(state.state),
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
    fetch: readEmptyProject,
    root: r.sb.root,
    home: r.sb.home,
    deviceRoot: r.sb.deviceRoot,
    handles: r.handles,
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
    expect(existsSync(r.sb.localBinding)).toBe(false);
    expect(existsSync(r.sb.credentials)).toBe(false);
  } finally {
    r.sb.close();
  }
}, 10_000);

test("remote connect reports a tunnel process that ended before recording any state", async () => {
  const { rig: r, service } = rig({
    process: fakeProcess().port,
    handoff: {
      start: (_executable, _argv, options) => {
        options.onStarted?.(SUPERVISOR_PID);
        return Promise.resolve();
      },
    },
    processAlive: () => false,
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
    expect(failed.error.message).toContain("The tunnel did not become ready");
    expect(existsSync(r.sb.localBinding)).toBe(false);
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
        stateFile: checkoutTunnelFiles(r.sb.root)[0],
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

for (const mode of ["file", "handles"] as const)
  test(`reconnect refuses to overwrite a token renewed during proof in ${mode}`, async () => {
    const renewed = tokenFor("0123456789abcdef", "R".repeat(43));
    const storeValues = new Map<string, string>();
    const handles: ForgeHandleStore | undefined =
      mode === "handles"
        ? {
            backend: "memory",
            get: (name) => Promise.resolve(storeValues.get(name)),
            set: (name, value) => {
              storeValues.set(name, value);
              return Promise.resolve(true);
            },
            delete: (name) => {
              storeValues.delete(name);
              return Promise.resolve(true);
            },
          }
        : undefined;
    const noHandles = {
      kind: "unavailable" as const,
      reason: "none",
      remedy: "none",
    };
    let renewOnProof = false;
    const sizeAfterRenew = { count: 0 };
    const { rig: r, service } = rig({
      handles: handles ?? noHandles,
      fetch: async (url, init) => {
        if (renewOnProof) {
          renewOnProof = false;
          const store = credentialStore(openCloudFiles(r.sb.home), {
            handles: handles ?? noHandles,
          });
          await store.save({
            origin: LAN_ORIGIN,
            identity: PROJECT_ID,
            project: PROJECT,
            localDevice: "dev-1",
            device: "dev-1",
            id: "0123456789abcdef",
            token: renewed,
          });
          sizeAfterRenew.count = storeValues.size;
        }
        return readEmptyProject(url, init);
      },
    });
    try {
      await service.remoteConnect({
        url: LAN_ORIGIN,
        project: PROJECT,
        tokenStdin: true,
      });
      renewOnProof = true;
      const refused = await failure(() =>
        service.remoteConnect({
          url: LAN_ORIGIN,
          project: PROJECT,
          tokenStdin: true,
        }),
      );
      expect(refused.error.code).toBe("INPUT_CONFLICT");
      expect(refused.error.message).toContain("renewed meanwhile");
      expect(refused.error.message).toContain("Nothing was changed");
      expect(refused.error.repair).toContain("still works");
      expect(refused.error.repair).not.toContain("connect again");
      expectNoToken(JSON.stringify(refused.error));
      expect(JSON.stringify(refused.error)).not.toContain(renewed);
      const store = credentialStore(openCloudFiles(r.sb.home), {
        handles: handles ?? noHandles,
      });
      const saved = await resolveCredential(
        store,
        { origin: LAN_ORIGIN, identity: PROJECT_ID, project: PROJECT },
        r.clk.now(),
      );
      expect(saved.token).toBe(renewed);
      if (handles) expect(storeValues.size).toBe(sizeAfterRenew.count);
    } finally {
      r.sb.close();
    }
  }, 10_000);

test("connecting with a different token id still replaces an entry renewed during proof", async () => {
  const renewedOld = tokenFor("0123456789abcdef", "R".repeat(43));
  const replacement = tokenFor("fedcba9876543210", "N".repeat(43));
  let incoming = TOKEN;
  let renewOnProof = false;
  const { rig: r, service } = rig({
    readStdin: () => Promise.resolve(`${incoming}\n`),
    fetch: async (url, init) => {
      if (renewOnProof) {
        renewOnProof = false;
        const store = credentialStore(openCloudFiles(r.sb.home), {
          handles: r.handles,
        });
        await store.save({
          origin: LAN_ORIGIN,
          identity: PROJECT_ID,
          project: PROJECT,
          localDevice: "dev-1",
          device: "dev-1",
          id: "0123456789abcdef",
          token: renewedOld,
        });
      }
      return readEmptyProject(url, init);
    },
  });
  try {
    await service.remoteConnect({
      url: LAN_ORIGIN,
      project: PROJECT,
      tokenStdin: true,
    });
    incoming = replacement;
    renewOnProof = true;
    const connected = await service.remoteConnect({
      url: LAN_ORIGIN,
      project: PROJECT,
      tokenStdin: true,
    });
    expect(connected.tokenId).toBe("fedcba9876543210");
    const store = credentialStore(openCloudFiles(r.sb.home), {
      handles: r.handles,
    });
    const saved = await resolveCredential(
      store,
      { origin: LAN_ORIGIN, identity: PROJECT_ID, project: PROJECT },
      r.clk.now(),
    );
    expect(saved.token).toBe(replacement);
  } finally {
    r.sb.close();
  }
}, 10_000);

test("reconnect with a handle store accepts a save of the same token during proof", async () => {
  const storeValues = new Map<string, string>();
  const handles: ForgeHandleStore = {
    backend: "memory",
    get: (name) => Promise.resolve(storeValues.get(name)),
    set: (name, value) => {
      storeValues.set(name, value);
      return Promise.resolve(true);
    },
    delete: (name) => {
      storeValues.delete(name);
      return Promise.resolve(true);
    },
  };
  let resaveOnProof = false;
  let refAfterResave = "";
  const { rig: r, service } = rig({
    handles,
    fetch: async (url, init) => {
      if (resaveOnProof) {
        resaveOnProof = false;
        const store = credentialStore(openCloudFiles(r.sb.home), { handles });
        await store.save({
          origin: LAN_ORIGIN,
          identity: PROJECT_ID,
          project: PROJECT,
          localDevice: "dev-1",
          device: "dev-1",
          id: "0123456789abcdef",
          token: TOKEN,
        });
        refAfterResave =
          store.lookup(
            { origin: LAN_ORIGIN, identity: PROJECT_ID, project: PROJECT },
            -Infinity,
          )?.token ?? "";
      }
      return readEmptyProject(url, init);
    },
  });
  try {
    await service.remoteConnect({
      url: LAN_ORIGIN,
      project: PROJECT,
      tokenStdin: true,
    });
    const store = credentialStore(openCloudFiles(r.sb.home), { handles });
    const refBefore = store.lookup(
      { origin: LAN_ORIGIN, identity: PROJECT_ID, project: PROJECT },
      -Infinity,
    )?.token;
    const snapshot = readRemovableBinding(r.sb.root);
    if (snapshot !== undefined)
      removeBinding(r.sb.root, snapshot.bytes, snapshot.path);
    resaveOnProof = true;
    const connected = await service.remoteConnect({
      url: LAN_ORIGIN,
      project: PROJECT,
      tokenStdin: true,
    });
    expect(refAfterResave).not.toBe(refBefore);
    expect(connected.binding).toBe("created");
    expect(existsSync(join(r.sb.root, LOCAL_BINDING_PATH))).toBe(true);
    const saved = await resolveCredential(
      store,
      { origin: LAN_ORIGIN, identity: PROJECT_ID, project: PROJECT },
      r.clk.now(),
    );
    expect(saved.token).toBe(TOKEN);
    expect(storeValues.size).toBe(1);
  } finally {
    r.sb.close();
  }
}, 10_000);

test("reconnect with a handle store refuses when the new handle cannot be resolved", async () => {
  const storeValues = new Map<string, string>();
  const handles: ForgeHandleStore = {
    backend: "memory",
    get: (name) => Promise.resolve(storeValues.get(name)),
    set: (name, value) => {
      storeValues.set(name, value);
      return Promise.resolve(true);
    },
    delete: (name) => {
      storeValues.delete(name);
      return Promise.resolve(true);
    },
  };
  let breakHandleOnProof = false;
  const { rig: r, service } = rig({
    handles,
    fetch: async (url, init) => {
      if (breakHandleOnProof) {
        breakHandleOnProof = false;
        const store = credentialStore(openCloudFiles(r.sb.home), { handles });
        await store.save({
          origin: LAN_ORIGIN,
          identity: PROJECT_ID,
          project: PROJECT,
          localDevice: "dev-1",
          device: "dev-1",
          id: "0123456789abcdef",
          token: TOKEN,
        });
        storeValues.clear();
      }
      return readEmptyProject(url, init);
    },
  });
  try {
    await service.remoteConnect({
      url: LAN_ORIGIN,
      project: PROJECT,
      tokenStdin: true,
    });
    const snapshot = readRemovableBinding(r.sb.root);
    if (snapshot !== undefined)
      removeBinding(r.sb.root, snapshot.bytes, snapshot.path);
    breakHandleOnProof = true;
    const refused = await failure(() =>
      service.remoteConnect({
        url: LAN_ORIGIN,
        project: PROJECT,
        tokenStdin: true,
      }),
    );
    expect(refused.error.code).toBe("INPUT_CONFLICT");
    expect(refused.error.message).toContain("Nothing was changed");
    expect(refused.error.repair).toContain("new token");
    expect(refused.error.repair).toContain("home");
    expect(existsSync(join(r.sb.root, LOCAL_BINDING_PATH))).toBe(false);
  } finally {
    r.sb.close();
  }
}, 10_000);

for (const mode of ["file", "handles"] as const)
  test(`first connect refuses when another connect saves and renews the token during proof in ${mode}`, async () => {
    const renewed = tokenFor("0123456789abcdef", "R".repeat(43));
    const storeValues = new Map<string, string>();
    const handles: ForgeHandleStore | undefined =
      mode === "handles"
        ? {
            backend: "memory",
            get: (name) => Promise.resolve(storeValues.get(name)),
            set: (name, value) => {
              storeValues.set(name, value);
              return Promise.resolve(true);
            },
            delete: (name) => {
              storeValues.delete(name);
              return Promise.resolve(true);
            },
          }
        : undefined;
    const noHandles = {
      kind: "unavailable" as const,
      reason: "none",
      remedy: "none",
    };
    let saveAndRenewOnProof = true;
    const { rig: r, service } = rig({
      handles: handles ?? noHandles,
      fetch: async (url, init) => {
        if (saveAndRenewOnProof) {
          saveAndRenewOnProof = false;
          const store = credentialStore(openCloudFiles(r.sb.home), {
            handles: handles ?? noHandles,
          });
          await store.save({
            origin: LAN_ORIGIN,
            identity: PROJECT_ID,
            project: PROJECT,
            localDevice: "dev-1",
            device: "dev-1",
            id: "0123456789abcdef",
            token: renewed,
          });
        }
        return readEmptyProject(url, init);
      },
    });
    try {
      const refused = await failure(() =>
        service.remoteConnect({
          url: LAN_ORIGIN,
          project: PROJECT,
          tokenStdin: true,
        }),
      );
      expect(refused.error.code).toBe("INPUT_CONFLICT");
      expect(refused.error.message).toContain("renewed meanwhile");
      expect(refused.error.message).toContain("Nothing was changed");
      expect(refused.error.repair).toContain("forge remote connect");
      expect(refused.error.repair).not.toContain("still works");
      expectNoToken(JSON.stringify(refused.error));
      expect(JSON.stringify(refused.error)).not.toContain(renewed);
      expect(existsSync(join(r.sb.root, LOCAL_BINDING_PATH))).toBe(false);
      const store = credentialStore(openCloudFiles(r.sb.home), {
        handles: handles ?? noHandles,
      });
      const saved = await resolveCredential(
        store,
        { origin: LAN_ORIGIN, identity: PROJECT_ID, project: PROJECT },
        r.clk.now(),
      );
      expect(saved.token).toBe(renewed);
    } finally {
      r.sb.close();
    }
  }, 10_000);

for (const mode of ["file", "handles"] as const)
  test(`tunnel reconnect refuses and stops the new tunnel when the earlier address renewed during proof in ${mode}`, async () => {
    const renewed = tokenFor("0123456789abcdef", "R".repeat(43));
    const storeValues = new Map<string, string>();
    const handles: ForgeHandleStore | undefined =
      mode === "handles"
        ? {
            backend: "memory",
            get: (name) => Promise.resolve(storeValues.get(name)),
            set: (name, value) => {
              storeValues.set(name, value);
              return Promise.resolve(true);
            },
            delete: (name) => {
              storeValues.delete(name);
              return Promise.resolve(true);
            },
          }
        : undefined;
    const noHandles = {
      kind: "unavailable" as const,
      reason: "none",
      remedy: "none",
    };
    const proc = fakeProcess();
    const probe = rig({ process: proc.port });
    const r = probe.rig;
    const handoff = fakeHandoff(r.sb, { alive: r.alive });
    const ports = [18787, 18788];
    let renewOnProof = false;
    const service = createCloudLogin({
      fetch: async (url, init) => {
        if (renewOnProof) {
          renewOnProof = false;
          const store = credentialStore(openCloudFiles(r.sb.home), {
            handles: handles ?? noHandles,
          });
          await store.save({
            origin: "http://127.0.0.1:18787",
            identity: PROJECT_ID,
            project: PROJECT,
            localDevice: "dev-1",
            device: "dev-1",
            id: "0123456789abcdef",
            token: renewed,
          });
        }
        return readEmptyProject(url, init);
      },
      root: r.sb.root,
      home: r.sb.home,
      deviceRoot: r.sb.deviceRoot,
      handles: handles ?? noHandles,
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
      renewOnProof = true;
      const refused = await failure(() =>
        service.remoteConnect({
          url: "ssh://user@serve.example.test",
          tokenStdin: true,
        }),
      );
      expect(refused.error.code).toBe("INPUT_CONFLICT");
      expect(refused.error.message).toContain("renewed meanwhile");
      expect(refused.error.message).toContain("Nothing was changed");
      expect(refused.error.repair).toContain("new token");
      expect(refused.error.repair).toContain("home");
      expectNoToken(JSON.stringify(refused.error));
      expect(JSON.stringify(refused.error)).not.toContain(renewed);
      expect(r.killed).toContain(SUPERVISOR_PID + 1);
      const binding = JSON.parse(
        readFileSync(r.sb.localBinding, "utf8"),
      ) as Record<string, unknown>;
      expect(binding.origin).toBe("http://127.0.0.1:18787");
      const store = credentialStore(openCloudFiles(r.sb.home), {
        handles: handles ?? noHandles,
      });
      const saved = await resolveCredential(
        store,
        {
          origin: "http://127.0.0.1:18787",
          identity: PROJECT_ID,
          project: PROJECT,
        },
        r.clk.now(),
      );
      expect(saved.token).toBe(renewed);
    } finally {
      r.sb.close();
    }
  }, 10_000);

test("status names the missing login and reconnect command when no login is saved", async () => {
  const { rig: r, service } = rig();
  try {
    writeFileSync(
      r.sb.localBinding,
      JSON.stringify({
        schema: 1,
        identity: PROJECT_ID,
        origin: LAN_ORIGIN,
        project: PROJECT,
      }),
    );
    const status = await service.remoteStatus({});
    expect(status).toMatchObject({
      status: "configured",
      origin: LAN_ORIGIN,
      project: PROJECT,
      device: "dev-1",
    });
    expect(status.tokenId).toBeUndefined();
    expect(status.message).toContain("No usable login is saved");
    expect(status.message).toContain(
      `forge remote connect ${LAN_ORIGIN} --project ${PROJECT} --token-file <path>`,
    );
    expectNoToken(JSON.stringify(status));
  } finally {
    r.sb.close();
  }
}, 10_000);

test("status names the missing login and reconnect command when the saved login is expired", async () => {
  const { rig: r, service } = rig();
  try {
    await service.remoteConnect({
      url: LAN_ORIGIN,
      project: PROJECT,
      tokenStdin: true,
    });
    const saved = JSON.parse(readFileSync(r.sb.credentials, "utf8")) as {
      schema: 1;
      entries: Record<string, { expiresAt?: string }>;
    };
    const key = Object.keys(saved.entries)[0]!;
    saved.entries[key]!.expiresAt = new Date(r.clk.now() - 1000).toISOString();
    writeFileSync(r.sb.credentials, JSON.stringify(saved));
    const status = await service.remoteStatus({});
    expect(status).toMatchObject({
      status: "configured",
      origin: LAN_ORIGIN,
      project: PROJECT,
      device: "dev-1",
    });
    expect(status.tokenId).toBeUndefined();
    expect(status.message).toContain("No usable login is saved");
    expect(status.message).toContain(
      `forge remote connect ${LAN_ORIGIN} --project ${PROJECT} --token-file <path>`,
    );
    expect(JSON.stringify(status)).not.toContain(TOKEN);
    expectNoToken(JSON.stringify(status));
  } finally {
    r.sb.close();
  }
}, 10_000);

test("a failed reconnect keeps the login that was already saved", async () => {
  const nextToken = tokenFor("fedcba9876543210");
  let refuse = false;
  const { rig: r, service } = rig({
    readStdin: () => Promise.resolve(`${refuse ? nextToken : TOKEN}\n`),
    fetch: (url, init) => {
      if (!refuse) return readEmptyProject(url, init);
      return Promise.resolve(
        json(
          {
            ok: false,
            status: "FAIL",
            error: { code: "AUTH_REVOKED", message: "revoked", retry: "never" },
            warnings: [],
          },
          401,
        ),
      );
    },
  });
  try {
    await service.remoteConnect({
      url: LAN_ORIGIN,
      project: PROJECT,
      tokenStdin: true,
    });
    refuse = true;
    const failed = await failure(() =>
      service.remoteConnect({
        url: LAN_ORIGIN,
        project: PROJECT,
        tokenStdin: true,
      }),
    );
    expect(failed.error.code).toBe("AUTH_REVOKED");
    expect(failed.error.repair).toContain("Nothing was saved");
    const store = credentialStore(openCloudFiles(r.sb.home), {
      handles: r.handles,
    });
    const kept = await resolveCredential(
      store,
      { origin: LAN_ORIGIN, identity: PROJECT_ID, project: PROJECT },
      r.clk.now(),
    );
    expect(kept.id).toBe("0123456789abcdef");
    expect(kept.token).toBe(TOKEN);
    const status = await service.remoteStatus({});
    expect(status).toMatchObject({
      status: "configured",
      origin: LAN_ORIGIN,
      project: PROJECT,
      tokenId: "0123456789abcdef",
    });
    expectNoToken(JSON.stringify(status));
  } finally {
    r.sb.close();
  }
}, 10_000);

test("defaultRemoteHealthCheck rejects redirects and bodies over 4 KiB", async () => {
  const server = createServer((req, res) => {
    if (req.url === "/redirect/healthz") {
      res.writeHead(302, { location: "/ok/healthz" });
      res.end();
      return;
    }
    if (req.url === "/large/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"ok":true}');
      res.end(" ".repeat(5000));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (address === null || typeof address === "string")
      throw new Error("Expected TCP address");
    const base = `http://127.0.0.1:${address.port}`;
    const signal = new AbortController().signal;
    expect(await defaultRemoteHealthCheck(`${base}/ok`, signal)).toBe(true);
    expect(await defaultRemoteHealthCheck(`${base}/redirect`, signal)).toBe(
      false,
    );
    expect(await defaultRemoteHealthCheck(`${base}/large`, signal)).toBe(false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 10_000);
