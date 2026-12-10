import { lookup } from "node:dns/promises";
import { createServer, isIP } from "node:net";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { nodeDeviceIdentity } from "../adapters/fs/device-identity.ts";
import { removeDurable } from "../adapters/fs/durable-io.ts";
import { envValue } from "../adapters/process/env.ts";
import {
  createProcessPort,
  processCommandLine,
  processStartTime,
} from "../adapters/process/index.ts";
import {
  isPrivateOriginHost,
  validateProject,
  validateRemoteOrigin,
  validateStoredOrigin,
} from "../adapters/http/origin.ts";
import {
  openAuthorityLock,
  type AuthorityLock,
} from "../adapters/store-sqlite/authority-lock.ts";
import { ForgeFailure } from "../contract/failure.ts";
import { validateWithSchema } from "../contract/schema.ts";
import type {
  RemoteConnectResult,
  RemoteDisconnectResult,
  RemoteStatusResult,
  RemoteTransport,
} from "../ports/cloud-login.ts";
import type {
  ProcessHandoffPort,
  ProcessStartIdentity,
} from "../ports/process-handoff.ts";
import type { ProcessPort } from "../ports/process.ts";
import {
  BINDING_PATH,
  checkBindingBytes,
  credentialStore,
  isEphemeralTunnelOrigin,
  openCloudFiles,
  readBinding,
  readBindingSnapshot,
  removeBinding,
  resolveTarget,
  writeTunnelBinding,
} from "./cloud-profile.ts";
import { readProjectManifest } from "./project-manifest.ts";
import { wireDeviceId } from "./wire-device.ts";

export const REMOTE_TUNNEL_ENV = "FORGE_REMOTE_TUNNEL";
export const TUNNEL_STATE_FILE = "remote-tunnel.json";
export const TAILSCALE_BIND_GUIDANCE =
  "On the serve host, bind forge serve from its first-boot network configuration on the tailnet interface only; no network bind is baked into Forge images. The tailnet name resolves over the encrypted WireGuard or Headscale tunnel.";
export const CLOUD_HOSTED_ORIGIN_HINT =
  "Use an https:// origin for a public host, a private or loopback http:// origin for LAN and tailnet hosts, ssh://user@host for an SSH tunnel, cloudflared://<serve-port> for a Cloudflare quick tunnel, or tailscale://<machine> for a tailnet name.";

const TUNNEL_SUPERVISION = {
  cleanupTimeoutMs: 5000,
  pollIntervalMs: 25,
  drainTimeoutMs: 250,
  maxConcurrent: 1,
};
const TOKEN = /^fct_([0-9a-f]{16})\.[A-Za-z0-9_-]{43}$/;
const DAY_MS = 86_400_000;
const DEFAULT_SERVE_PORT = 8787;
const QUICK_TUNNEL_URL = /https:\/\/[a-z0-9][a-z0-9-]*\.trycloudflare\.com/;
export const TAILSCALE_DNS_TIMEOUT_MS = 1500;

const CONNECT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["url"],
  properties: {
    url: { type: "string", minLength: 1, maxLength: 500 },
    project: { type: "string", minLength: 1, maxLength: 64 },
    tokenStdin: { type: "boolean" },
    tokenFile: { type: "string", minLength: 1, maxLength: 500 },
    insecure: { type: "boolean" },
    servePort: { type: "integer", minimum: 1, maximum: 65535 },
    localPort: { type: "integer", minimum: 1, maximum: 65535 },
  },
} as const;
const EMPTY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {},
} as const;

export type TunnelTransport = "ssh" | "cloudflared";

export interface TunnelOwner {
  readonly checkout: string;
  readonly identity: string;
  readonly project: string;
}

export interface TunnelConfig {
  readonly transport: TunnelTransport;
  readonly destination?: string;
  readonly sshPort?: number;
  readonly localPort?: number;
  readonly servePort: number;
  readonly home: string;
  readonly cwd: string;
  readonly owner?: TunnelOwner;
}

export interface TunnelState {
  readonly schema: 1;
  readonly pid: number;
  readonly transport: string;
  readonly state: string;
  readonly servePort: number;
  readonly origin?: string;
  readonly localPort?: number;
  readonly destination?: string;
  readonly sshPort?: number;
  readonly updatedAt: string;
  readonly startedAt?: string;
  readonly command?: string;
  readonly owner?: TunnelOwner;
}

export type ProcessIdentity = ProcessStartIdentity;

export interface RemoteDeps {
  readonly root: string;
  readonly home: string | undefined;
  readonly deviceRoot: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly signal: AbortSignal;
  readonly now?: () => number;
  readonly wait?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly security?: {
    directory(path: string, created?: boolean): void;
    file(path: string): void;
  };
  readonly process?: ProcessPort;
  readonly handoff?: ProcessHandoffPort;
  readonly readStdin?: () => Promise<string>;
  readonly readTokenFile?: (path: string) => string;
  readonly healthCheck?: (
    origin: string,
    signal: AbortSignal,
  ) => Promise<boolean>;
  readonly readTailscaleStatus?: () => Promise<string>;
  readonly hostnameResolvable?: (hostname: string) => Promise<boolean>;
  readonly tailscaleDnsTimeoutMs?: number;
  readonly pickPort?: () => Promise<number>;
  readonly killProcess?: (pid: number) => void;
  readonly processAlive?: (pid: number) => boolean;
  readonly processIdentity?: (pid: number) => ProcessIdentity;
  readonly readyTimeoutMs?: number;
  readonly openAuthority?: (root: string) => Promise<AuthorityLock>;
}

export interface ResolvedRemote {
  readonly transport: RemoteTransport;
  readonly origin?: string;
  readonly tunnel?: TunnelConfig;
  readonly guidance?: string;
  readonly tailscaleAddress?: string;
}

const failed = (code: string, message: string, repair?: string): ForgeFailure =>
  new ForgeFailure({
    code,
    message,
    retry: "never",
    ...(repair === undefined ? {} : { repair }),
  });
const invalidInput = (message: string): ForgeFailure =>
  failed("INPUT_INVALID", message);
const cancelled = (): ForgeFailure =>
  failed("INVOCATION_CANCELLED", "The remote operation was cancelled.");

export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export async function defaultRemoteHealthCheck(
  origin: string,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    const response = await fetch(`${origin}/healthz`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
    });
    if (!response.ok) return false;
    const text = await response.text();
    return text.includes('"ok"');
  } catch {
    return false;
  }
}

export function pickFreePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        typeof address === "object" && address !== null
          ? resolve(address.port)
          : reject(new Error("no port")),
      );
    });
  });
}

export function cloudflaredQuickTunnelCommand(servePort: number): string {
  return `cloudflared tunnel --url http://127.0.0.1:${servePort}`;
}

export function sshTunnelArgs(
  destination: string,
  sshPort: number,
  localPort: number,
  servePort: number,
): readonly string[] {
  return [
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
    String(sshPort),
    "-L",
    `127.0.0.1:${localPort}:127.0.0.1:${servePort}`,
    destination,
  ];
}

export function cloudflaredTunnelArgs(servePort: number): readonly string[] {
  return ["tunnel", "--url", `http://127.0.0.1:${servePort}`];
}

const TUNNEL_INHERITED_ENV = [
  "PATH",
  "PATHEXT",
  "SystemRoot",
  "WINDIR",
  "ComSpec",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "SSH_AUTH_SOCK",
] as const;

export function tunnelEnvironment(
  config: TunnelConfig,
  source: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const defined = Object.fromEntries(
    Object.entries(source).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
  const env: Record<string, string> = {};
  for (const name of TUNNEL_INHERITED_ENV) {
    const value = envValue(defined, name, platform);
    if (value !== undefined) env[name] = value;
  }
  env[REMOTE_TUNNEL_ENV] = JSON.stringify({ schema: 1, ...config });
  return env;
}

function tunnelOwnerOf(value: unknown): TunnelOwner | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return undefined;
  const owner = value as Record<string, unknown>;
  if (
    typeof owner.checkout !== "string" ||
    owner.checkout === "" ||
    typeof owner.identity !== "string" ||
    owner.identity === "" ||
    typeof owner.project !== "string" ||
    owner.project === ""
  )
    return undefined;
  return {
    checkout: owner.checkout,
    identity: owner.identity,
    project: owner.project,
  };
}

export function tunnelOwner(
  root: string,
  wireDevice: string,
  identity: string,
  project: string,
): TunnelOwner {
  const canonical = resolve(root);
  const normalized =
    process.platform === "win32" ? canonical.toLowerCase() : canonical;
  return {
    checkout: createHash("sha256")
      .update(`${wireDevice}\0${normalized}`)
      .digest("hex"),
    identity,
    project,
  };
}

export function readTunnelConfig(
  env: Readonly<Record<string, string | undefined>>,
): TunnelConfig | undefined {
  const text = env[REMOTE_TUNNEL_ENV];
  if (text === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null || Array.isArray(value))
      return undefined;
    const f = value as Record<string, unknown>;
    const servePort = f.servePort;
    if (
      f.schema !== 1 ||
      (f.transport !== "ssh" && f.transport !== "cloudflared") ||
      typeof servePort !== "number" ||
      !Number.isInteger(servePort) ||
      servePort < 1 ||
      servePort > 65535 ||
      typeof f.home !== "string" ||
      f.home === "" ||
      typeof f.cwd !== "string" ||
      f.cwd === ""
    )
      return undefined;
    const owner = f.owner === undefined ? undefined : tunnelOwnerOf(f.owner);
    if (f.owner !== undefined && owner === undefined) return undefined;
    if (f.transport === "ssh") {
      if (
        typeof f.destination !== "string" ||
        f.destination === "" ||
        typeof f.localPort !== "number" ||
        !Number.isInteger(f.localPort) ||
        typeof f.sshPort !== "number"
      )
        return undefined;
      return {
        transport: "ssh",
        destination: f.destination,
        sshPort: f.sshPort,
        localPort: f.localPort,
        servePort,
        home: f.home,
        cwd: f.cwd,
        ...(owner === undefined ? {} : { owner }),
      };
    }
    return {
      transport: "cloudflared",
      servePort,
      home: f.home,
      cwd: f.cwd,
      ...(owner === undefined ? {} : { owner }),
    };
  } catch {
    return undefined;
  }
}

export function tunnelStatePath(home: string): string {
  return join(home, ".forge", "cloud", TUNNEL_STATE_FILE);
}

function writeTunnelState(
  files: ReturnType<typeof openCloudFiles>,
  state: TunnelState,
): void {
  files.write(TUNNEL_STATE_FILE, `${JSON.stringify(state)}\n`);
}

function parseTunnelState(text: string): TunnelState | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null || Array.isArray(value))
      return undefined;
    const f = value as Record<string, unknown>;
    if (
      f.schema !== 1 ||
      typeof f.pid !== "number" ||
      !Number.isInteger(f.pid) ||
      f.pid <= 0 ||
      typeof f.transport !== "string" ||
      typeof f.state !== "string" ||
      typeof f.servePort !== "number"
    )
      return undefined;
    const owner = f.owner === undefined ? undefined : tunnelOwnerOf(f.owner);
    if (f.owner !== undefined && owner === undefined) return undefined;
    return {
      schema: 1,
      pid: f.pid,
      transport: f.transport,
      state: f.state,
      servePort: f.servePort,
      ...(typeof f.origin === "string" ? { origin: f.origin } : {}),
      ...(typeof f.localPort === "number" ? { localPort: f.localPort } : {}),
      ...(typeof f.destination === "string"
        ? { destination: f.destination }
        : {}),
      ...(typeof f.sshPort === "number" ? { sshPort: f.sshPort } : {}),
      updatedAt: typeof f.updatedAt === "string" ? f.updatedAt : "",
      ...(typeof f.startedAt === "string" && f.startedAt !== ""
        ? { startedAt: f.startedAt }
        : {}),
      ...(typeof f.command === "string" && f.command !== ""
        ? { command: f.command }
        : {}),
      ...(owner === undefined ? {} : { owner }),
    };
  } catch {
    return undefined;
  }
}

function readTunnelStateFrom(
  files: ReturnType<typeof openCloudFiles>,
): TunnelState | undefined {
  const text = files.read(TUNNEL_STATE_FILE);
  return text === undefined ? undefined : parseTunnelState(text);
}

export function writeTunnelStateFile(home: string, state: TunnelState): void {
  const files = openCloudFiles(home);
  const held = files.lock();
  try {
    writeTunnelState(files, state);
  } finally {
    held.release();
  }
}

export function readTunnelState(
  home: string | undefined,
): TunnelState | undefined {
  if (home === undefined || home === "") return undefined;
  try {
    return readTunnelStateFrom(openCloudFiles(home));
  } catch {
    return undefined;
  }
}

export function removeTunnelStateFile(home: string | undefined): void {
  if (home === undefined || home === "") return;
  try {
    const files = openCloudFiles(home);
    const held = files.lock();
    try {
      removeDurable(tunnelStatePath(home));
    } finally {
      held.release();
    }
  } catch {
    return;
  }
}

function lockConflict(error: unknown): boolean {
  return error instanceof ForgeFailure && error.error.code === "INPUT_CONFLICT";
}

async function withTunnelStateLock<T>(
  deps: Pick<RemoteDeps, "home" | "security" | "signal" | "wait">,
  run: (files: ReturnType<typeof openCloudFiles>) => T,
): Promise<T> {
  const files = openCloudFiles(deps.home, deps.security);
  const wait = deps.wait ?? abortableSleep;
  for (let attempt = 0; ; attempt++) {
    let held: { release(): void };
    try {
      held = files.lock();
    } catch (error) {
      if (!lockConflict(error) || attempt >= 39) throw error;
      await wait(25, deps.signal);
      continue;
    }
    try {
      return run(files);
    } finally {
      held.release();
    }
  }
}

export function defaultProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { code?: unknown }).code === "EPERM"
    );
  }
}

export interface SupervisorDeps {
  readonly process: ProcessPort;
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly healthCheck: (
    origin: string,
    signal: AbortSignal,
  ) => Promise<boolean>;
  readonly wait: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly now?: () => number;
  readonly writeState: (
    state: TunnelState,
  ) => void | boolean | Promise<void | boolean>;
  readonly signal: AbortSignal;
  readonly startupTimeoutMs?: number;
  readonly healthIntervalMs?: number;
  readonly backoffBaseMs?: number;
  readonly backoffMaxMs?: number;
  readonly processStartTime?: (pid: number) => string | undefined;
  readonly commandLine?: string;
}

export async function runTunnelSupervisor(
  config: TunnelConfig,
  deps: SupervisorDeps,
): Promise<void> {
  const now = deps.now ?? Date.now;
  const startupTimeout = deps.startupTimeoutMs ?? 15_000;
  const healthInterval = deps.healthIntervalMs ?? 250;
  const backoffBase = deps.backoffBaseMs ?? 250;
  const backoffMax = deps.backoffMaxMs ?? 30_000;
  const executableName = config.transport === "ssh" ? "ssh" : "cloudflared";
  const args =
    config.transport === "ssh"
      ? sshTunnelArgs(
          config.destination ?? "",
          config.sshPort ?? 22,
          config.localPort ?? 0,
          config.servePort,
        )
      : cloudflaredTunnelArgs(config.servePort);
  let origin =
    config.transport === "ssh"
      ? `http://127.0.0.1:${config.localPort ?? 0}`
      : undefined;
  let writable = true;
  let published = false;
  const write = async (state: string): Promise<void> => {
    if (!writable) return;
    const startedAt = (deps.processStartTime ?? processStartTime)(process.pid);
    try {
      const accepted = await deps.writeState({
        schema: 1,
        pid: process.pid,
        transport: config.transport,
        state,
        servePort: config.servePort,
        ...(origin === undefined ? {} : { origin }),
        ...(config.localPort === undefined
          ? {}
          : { localPort: config.localPort }),
        ...(config.destination === undefined
          ? {}
          : { destination: config.destination }),
        ...(config.sshPort === undefined ? {} : { sshPort: config.sshPort }),
        updatedAt: new Date(now()).toISOString(),
        ...(startedAt === undefined ? {} : { startedAt }),
        ...(deps.commandLine === undefined || deps.commandLine === ""
          ? {}
          : { command: deps.commandLine }),
        ...(config.owner === undefined ? {} : { owner: config.owner }),
      });
      if (accepted === false) {
        writable = false;
        return;
      }
      published = true;
    } catch (error) {
      if (!published) throw error;
      writable = false;
    }
  };
  let backoff = backoffBase;
  while (!deps.signal.aborted && writable) {
    const resolved = deps.process.resolve(executableName, deps.env);
    if (resolved.kind !== "resolved") {
      await write("backoff");
      if (!writable) break;
      try {
        await deps.wait(backoff, deps.signal);
      } catch {
        break;
      }
      backoff = Math.min(backoffMax, backoff * 2);
      continue;
    }
    origin =
      config.transport === "ssh"
        ? `http://127.0.0.1:${config.localPort ?? 0}`
        : undefined;
    let buffer = "";
    let exited = false;
    const attempt = new AbortController();
    const stopAttempt = (): void => attempt.abort();
    deps.signal.addEventListener("abort", stopAttempt, { once: true });
    await write("starting");
    if (!writable) break;
    const run = deps.process
      .run(resolved, args, {
        cwd: deps.cwd,
        env: deps.env,
        timeoutMs: 2_147_483_647,
        maxOutputBytes: 65_536,
        signal: attempt.signal,
        observer: {
          push(_stream, chunk) {
            buffer = (buffer + new TextDecoder().decode(chunk)).slice(-65_536);
          },
        },
      })
      .then(
        () => {
          exited = true;
        },
        () => {
          exited = true;
        },
      );
    let ready = false;
    const deadline = now() + startupTimeout;
    while (!exited && !deps.signal.aborted && writable) {
      if (config.transport === "cloudflared") {
        const found = QUICK_TUNNEL_URL.exec(buffer)?.[0];
        if (found !== undefined) origin = found;
      }
      if (
        origin !== undefined &&
        (await deps.healthCheck(origin, attempt.signal).catch(() => false))
      ) {
        if (exited && !attempt.signal.aborted) break;
        ready = true;
        await write("ready");
        backoff = backoffBase;
        break;
      }
      if (now() >= deadline) break;
      try {
        await deps.wait(healthInterval, attempt.signal);
      } catch {
        break;
      }
    }
    if ((!ready || !writable) && !exited && !deps.signal.aborted)
      attempt.abort();
    await run;
    deps.signal.removeEventListener("abort", stopAttempt);
    if (deps.signal.aborted || !writable) break;
    await write("backoff");
    if (!writable) break;
    try {
      await deps.wait(backoff, deps.signal);
    } catch {
      break;
    }
    backoff = Math.min(backoffMax, backoff * 2);
  }
  await write("stopped");
}

export async function runRemoteTunnelProcess(
  env: Readonly<Record<string, string | undefined>>,
  signal: AbortSignal,
): Promise<void> {
  const config = readTunnelConfig(env);
  if (config === undefined) return;
  const cleanEnv = Object.fromEntries(
    Object.entries(env).filter(
      (e): e is [string, string] => e[1] !== undefined,
    ),
  );
  const stateDeps = {
    home: config.home,
    signal,
    wait: abortableSleep,
  };
  await runTunnelSupervisor(config, {
    process: createProcessPort({ supervision: TUNNEL_SUPERVISION }),
    env: cleanEnv,
    cwd: config.cwd,
    healthCheck: defaultRemoteHealthCheck,
    wait: abortableSleep,
    writeState: async (state) =>
      withTunnelStateLock(stateDeps, (files) => {
        const current = readTunnelStateFrom(files);
        if (current !== undefined && current.pid !== state.pid) return false;
        writeTunnelState(files, state);
        return true;
      }),
    commandLine: process.argv.join(" "),
    signal,
  });
}

function parseUrl(input: string): URL {
  try {
    return new URL(input);
  } catch {
    throw invalidInput(
      `url must be an http(s) origin, ssh://user@host, cloudflared://<serve-port> or tailscale://<machine>; ${CLOUD_HOSTED_ORIGIN_HINT}`,
    );
  }
}

function portOf(value: number | undefined): number {
  if (
    value !== undefined &&
    (!Number.isInteger(value) || value < 1 || value > 65535)
  )
    throw invalidInput("servePort and localPort must be between 1 and 65535");
  return value ?? DEFAULT_SERVE_PORT;
}

function plainPath(url: URL): void {
  if (
    (url.pathname !== "" && url.pathname !== "/") ||
    url.search !== "" ||
    url.hash !== ""
  )
    throw invalidInput("url must name a host and port only, with no path");
}

export async function resolveRemote(
  input: string,
  options: {
    readonly insecure?: boolean;
    readonly servePort?: number;
    readonly localPort?: number;
  },
  deps: RemoteDeps,
): Promise<ResolvedRemote> {
  if (typeof deps.home !== "string" || deps.home === "")
    throw failed("UNAVAILABLE", "Remote connect needs a home directory");
  const home = deps.home;
  const url = parseUrl(input.trim());
  if (url.protocol === "http:" || url.protocol === "https:") {
    if (url.username !== "" || url.password !== "")
      throw invalidInput("url must not carry credentials");
    plainPath(url);
    return {
      transport: "direct",
      origin: validateRemoteOrigin(url.origin, options.insecure ?? false),
    };
  }
  if (url.protocol === "ssh:") {
    plainPath(url);
    const host = url.hostname.replace(/\.$/, "");
    if (host === "") throw invalidInput("ssh url must name a host");
    const user = decodeURIComponent(url.username);
    if (user !== "" && !/^[A-Za-z0-9._-]+$/.test(user))
      throw invalidInput("ssh url user name is not valid");
    const destinationHost = host.startsWith("[")
      ? host
      : host.includes(":")
        ? `[${host}]`
        : host;
    const destination =
      user === "" ? destinationHost : `${user}@${destinationHost}`;
    const localPort =
      options.localPort ?? (await (deps.pickPort ?? pickFreePort)());
    const servePort = portOf(options.servePort);
    return {
      transport: "ssh",
      origin: `http://127.0.0.1:${localPort}`,
      tunnel: {
        transport: "ssh",
        destination,
        sshPort: url.port === "" ? 22 : Number(url.port),
        localPort,
        servePort,
        home,
        cwd: deps.root,
      },
    };
  }
  if (url.protocol === "cloudflared:") {
    plainPath(url);
    if (url.username !== "" || url.password !== "")
      throw invalidInput("cloudflared url takes only a serve port");
    const hostPort = /^\d+$/.test(url.hostname)
      ? Number(url.hostname)
      : undefined;
    const servePort = portOf(
      options.servePort ??
        hostPort ??
        (url.port === "" ? undefined : Number(url.port)),
    );
    return {
      transport: "cloudflared",
      tunnel: {
        transport: "cloudflared",
        servePort,
        home,
        cwd: deps.root,
      },
      guidance: `This connection runs a managed quick tunnel against a forge serve on this machine: ${cloudflaredQuickTunnelCommand(servePort)}. No Cloudflare account is needed for a quick tunnel. To expose a serve host elsewhere, run that command there and connect directly to the https URL it prints.`,
    };
  }
  if (url.protocol === "tailscale:") {
    plainPath(url);
    if (url.username !== "" || url.password !== "")
      throw invalidInput("tailscale url takes only a machine name");
    const requested = (
      url.hostname === "" ? url.pathname.replace(/^\//, "") : url.hostname
    ).replace(/\.$/, "");
    const servePort = portOf(
      options.servePort ?? (url.port === "" ? undefined : Number(url.port)),
    );
    const resolution = await resolveTailscaleAddress(requested, deps);
    return {
      transport: "tailscale",
      origin: validateRemoteOrigin(
        `http://${originHost(resolution.address)}:${servePort}`,
        options.insecure ?? false,
      ),
      guidance: TAILSCALE_BIND_GUIDANCE,
      tailscaleAddress: resolution.address,
    };
  }
  throw invalidInput(
    `url scheme is not supported; ${CLOUD_HOSTED_ORIGIN_HINT}`,
  );
}

interface TailscaleMachine {
  readonly dns: string;
  readonly host: string;
  readonly ips: readonly string[];
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function tailscaleMachine(value: unknown): TailscaleMachine | undefined {
  const record = recordOf(value);
  if (record === undefined) return undefined;
  const dns = record.DNSName;
  const host = record.HostName;
  const ips = record.TailscaleIPs;
  return {
    dns: typeof dns === "string" ? dns.replace(/\.$/, "") : "",
    host: typeof host === "string" ? host : "",
    ips: Array.isArray(ips)
      ? ips.filter(
          (ip): ip is string => typeof ip === "string" && isIP(ip) !== 0,
        )
      : [],
  };
}

function tailscaleMachineMatches(
  machine: TailscaleMachine,
  wanted: string,
): boolean {
  const dns = machine.dns.toLowerCase();
  const firstLabel = dns.split(".")[0] ?? "";
  return (
    dns === wanted ||
    machine.host.toLowerCase() === wanted ||
    (firstLabel !== "" && firstLabel === wanted)
  );
}

async function defaultHostnameResolvable(hostname: string): Promise<boolean> {
  try {
    await lookup(hostname);
    return true;
  } catch {
    return false;
  }
}

async function boundedHostnameResolvable(
  hostname: string,
  resolver: (hostname: string) => Promise<boolean>,
  deps: RemoteDeps,
): Promise<boolean> {
  if (deps.signal.aborted) throw cancelled();
  const timeoutMs = deps.tailscaleDnsTimeoutMs ?? TAILSCALE_DNS_TIMEOUT_MS;
  return new Promise<boolean>((resolve, reject) => {
    let settled = false;
    const settle = (action: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      deps.signal.removeEventListener("abort", onAbort);
      action();
    };
    const onAbort = (): void => settle(() => reject(cancelled()));
    const timer = setTimeout(() => settle(() => resolve(false)), timeoutMs);
    deps.signal.addEventListener("abort", onAbort, { once: true });
    let attempt: Promise<boolean>;
    try {
      attempt = resolver(hostname);
    } catch {
      settle(() => resolve(false));
      return;
    }
    attempt.then(
      (value) => settle(() => resolve(value)),
      () => settle(() => resolve(false)),
    );
  });
}

async function readTailscaleStatus(deps: RemoteDeps): Promise<string> {
  if (deps.process === undefined)
    throw failed(
      "UNAVAILABLE",
      "tailscale status --json was tried, but the process service is unavailable",
    );
  const env = Object.fromEntries(
    Object.entries(deps.env).filter(
      (e): e is [string, string] => e[1] !== undefined,
    ),
  );
  const resolved = deps.process.resolve("tailscale", env);
  if (resolved.kind !== "resolved")
    throw failed(
      "UNAVAILABLE",
      "tailscale status --json was tried, but the tailscale command is unavailable on this machine",
      "Install Tailscale or Headscale client tools, or connect with the machine's Tailscale IP directly.",
    );
  const result = await deps.process.run(resolved, ["status", "--json"], {
    cwd: deps.root,
    env,
    timeoutMs: 10_000,
    maxOutputBytes: 1_048_576,
    signal: deps.signal,
  });
  if (result.exitCode !== 0)
    throw failed(
      "UNAVAILABLE",
      `tailscale status --json was tried, but the tailscale command exited ${result.exitCode ?? "without an exit code"}`,
      "Check tailscale is running and signed in on this machine.",
    );
  return result.stdout;
}

function originHost(address: string): string {
  return isIP(address) === 6 ? `[${address}]` : address;
}

async function resolveTailscaleAddress(
  requested: string,
  deps: RemoteDeps,
): Promise<{ address: string }> {
  const status = await (
    deps.readTailscaleStatus ?? (() => readTailscaleStatus(deps))
  )();
  let value: unknown;
  try {
    value = JSON.parse(status);
  } catch {
    throw failed(
      "UNAVAILABLE",
      "tailscale status --json was tried, but it gave no usable JSON answer",
    );
  }
  const root = recordOf(value);
  const self = tailscaleMachine(root?.Self);
  const machines: TailscaleMachine[] = [];
  if (self !== undefined) machines.push(self);
  const peers = recordOf(root?.Peer);
  if (peers !== undefined)
    for (const peer of Object.values(peers)) {
      const machine = tailscaleMachine(peer);
      if (machine !== undefined) machines.push(machine);
    }
  let match: TailscaleMachine | undefined;
  if (requested === "") {
    match = self;
    if (match === undefined)
      throw failed(
        "UNAVAILABLE",
        "tailscale status --json was tried, but it named no local machine",
        "Name the serve machine, for example tailscale://servebox.",
      );
  } else {
    const wanted = requested.toLowerCase();
    match = machines.find((machine) =>
      tailscaleMachineMatches(machine, wanted),
    );
    if (match === undefined)
      throw invalidInput(
        `tailscale status --json was tried for "${requested}", but no peer matched HostName, the first DNSName label, or the full MagicDNS name`,
      );
  }
  const hostnameResolvable =
    deps.hostnameResolvable ?? defaultHostnameResolvable;
  const dnsResolves =
    match.dns !== "" &&
    (await boundedHostnameResolvable(match.dns, hostnameResolvable, deps));
  if (dnsResolves) return { address: match.dns };
  const ip =
    match.ips.find((candidate) => isIP(candidate) === 4) ??
    match.ips.find((candidate) => isIP(candidate) === 6);
  if (ip !== undefined) return { address: ip };
  const dnsFact =
    match.dns === ""
      ? "the peer has no DNSName"
      : `"${match.dns}" did not resolve`;
  throw failed(
    "UNAVAILABLE",
    `tailscale status --json matched the requested machine, but ${dnsFact} and TailscaleIPs held no usable IPv4 or IPv6 address`,
    "Check the peer is online in tailscale status, or connect with a direct URL.",
  );
}

function localDeviceId(deps: RemoteDeps): string {
  const override = deps.env.FORGE_DEVICE_ID?.trim() || undefined;
  try {
    if (override !== undefined) {
      if (override.length > 256 || /[\s/\\]/.test(override))
        throw new Error("invalid");
      return override;
    }
    return nodeDeviceIdentity(deps.deviceRoot).acquire();
  } catch {
    throw new ForgeFailure({
      code: "CONTEXT_MISSING",
      message:
        "A device identity is unavailable; set FORGE_DEVICE_ID to a readable id without spaces or slashes.",
      missing: ["device"],
      retry: "never",
    });
  }
}

function knownWireDevice(deps: RemoteDeps): string | undefined {
  const override = deps.env.FORGE_DEVICE_ID?.trim() || undefined;
  if (
    override !== undefined &&
    override.length <= 256 &&
    !/[\s/\\]/.test(override)
  )
    return wireDeviceId(override);
  try {
    const local = nodeDeviceIdentity(deps.deviceRoot).read();
    return local === undefined ? undefined : wireDeviceId(local);
  } catch {
    return undefined;
  }
}

async function readToken(
  given: {
    readonly tokenStdin?: boolean;
    readonly tokenFile?: string;
  },
  deps: RemoteDeps,
): Promise<string> {
  const fromStdin = given.tokenStdin === true;
  const fromFile = given.tokenFile !== undefined;
  if (fromStdin === fromFile)
    throw invalidInput(
      "Pass exactly one of --token-stdin or --token-file; the token is never accepted on the command line",
    );
  let text: string;
  try {
    if (fromStdin) {
      if (deps.readStdin !== undefined) text = await deps.readStdin();
      else {
        const chunks: string[] = [];
        let size = 0;
        for await (const chunk of process.stdin) {
          size += String(chunk).length;
          if (size > 8192) throw new Error("too large");
          chunks.push(String(chunk));
        }
        text = chunks.join("");
      }
    } else {
      const path = given.tokenFile ?? "";
      const target = isAbsolute(path) ? path : join(deps.root, path);
      if (deps.readTokenFile === undefined) throw new Error("unavailable");
      text = deps.readTokenFile(target);
    }
  } catch {
    throw invalidInput(
      "The device token could not be read; pass --token-stdin or --token-file with a readable private file",
    );
  }
  const token = text.trim();
  if (!TOKEN.test(token))
    throw invalidInput("The device token is not a well-formed device token");
  return token;
}

export function tunnelEntrypoint(): string {
  const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
  return fileURLToPath(
    new URL(`../../bin/remote-tunnel.${extension}`, import.meta.url),
  );
}

function defaultProcessIdentity(pid: number): ProcessIdentity {
  const startedAt = processStartTime(pid);
  const command = processCommandLine(pid);
  return {
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(command === undefined ? {} : { command }),
  };
}

function supervisorIdentityVerified(
  state: TunnelState,
  deps: RemoteDeps,
): boolean {
  const current = (deps.processIdentity ?? defaultProcessIdentity)(state.pid);
  if (state.startedAt !== undefined && state.startedAt !== "") {
    if (current.startedAt !== state.startedAt) return false;
    if (state.command !== undefined && current.command !== undefined) {
      if (state.command.includes("remote-tunnel"))
        return current.command.includes("remote-tunnel");
      return (
        current.command === state.command ||
        current.command.includes(state.command) ||
        state.command.includes(current.command)
      );
    }
    return true;
  }
  return (
    state.command !== undefined &&
    current.command?.includes("remote-tunnel") === true
  );
}

function liveVerifiedTunnel(state: TunnelState, deps: RemoteDeps): boolean {
  return (
    (deps.processAlive ?? defaultProcessAlive)(state.pid) &&
    supervisorIdentityVerified(state, deps)
  );
}

function sameTunnelInstance(
  expected: TunnelState,
  current: TunnelState,
): boolean {
  if (expected.pid !== current.pid) return false;
  if (expected.startedAt !== undefined || current.startedAt !== undefined)
    return (
      expected.startedAt !== undefined &&
      expected.startedAt === current.startedAt
    );
  if (expected.command !== undefined || current.command !== undefined)
    return (
      expected.command !== undefined && expected.command === current.command
    );
  return expected.updatedAt === current.updatedAt;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String(error.code)
    : undefined;
}

async function removeTunnelStateFileIfCurrent(
  deps: RemoteDeps,
  expected: TunnelState,
): Promise<boolean> {
  if (deps.home === undefined || deps.home === "") return false;
  try {
    return await withTunnelStateLock(deps, (files) => {
      const current = readTunnelStateFrom(files);
      if (current === undefined || !sameTunnelInstance(expected, current))
        return false;
      try {
        removeDurable(tunnelStatePath(deps.home ?? ""));
      } catch (error) {
        if (errorCode(error) !== "ENOENT") throw error;
      }
      return true;
    });
  } catch {
    return false;
  }
}

async function waitForProcessExit(
  deps: RemoteDeps,
  pid: number,
  timeoutMs: number,
): Promise<boolean> {
  const probe = deps.processAlive ?? defaultProcessAlive;
  const alive = (victim: number): boolean => {
    try {
      return probe(victim);
    } catch {
      return true;
    }
  };
  if (!alive(pid)) return true;
  const wait = deps.wait ?? abortableSleep;
  const now = deps.now ?? Date.now;
  const deadline = now() + timeoutMs;
  while (now() < deadline && alive(pid)) {
    try {
      await wait(50, deps.signal);
    } catch {
      break;
    }
  }
  return !alive(pid);
}

function signalTunnelProcess(deps: RemoteDeps, pid: number): boolean {
  try {
    (deps.killProcess ?? ((victim: number) => process.kill(victim, "SIGTERM")))(
      pid,
    );
    return true;
  } catch (error) {
    if (errorCode(error) === "ESRCH") return true;
    try {
      return !(deps.processAlive ?? defaultProcessAlive)(pid);
    } catch {
      return false;
    }
  }
}

async function stopVerifiedTunnelProcess(
  deps: RemoteDeps,
  state: TunnelState,
  timeoutMs: number,
): Promise<boolean> {
  if (!signalTunnelProcess(deps, state.pid)) return false;
  const stopped = await waitForProcessExit(deps, state.pid, timeoutMs);
  if (stopped) await removeTunnelStateFileIfCurrent(deps, state);
  return stopped;
}

async function stopTunnelInstance(
  deps: RemoteDeps,
  state: TunnelState,
  timeoutMs = 5_000,
): Promise<boolean> {
  const alive = deps.processAlive ?? defaultProcessAlive;
  if (!alive(state.pid)) {
    await removeTunnelStateFileIfCurrent(deps, state);
    return true;
  }
  if (!supervisorIdentityVerified(state, deps)) return false;
  return stopVerifiedTunnelProcess(deps, state, timeoutMs);
}

function tunnelOwnedBy(state: TunnelState, owner: TunnelOwner): boolean {
  return (
    state.owner?.checkout === owner.checkout &&
    state.owner.identity === owner.identity &&
    state.owner.project === owner.project
  );
}

function tunnelOwnedHere(
  state: TunnelState,
  deps: RemoteDeps,
  identity: string | undefined,
): boolean {
  const owner = state.owner;
  const device = knownWireDevice(deps);
  if (owner === undefined || device === undefined) return false;
  if (identity !== undefined && owner.identity !== identity) return false;
  return (
    owner.checkout ===
    tunnelOwner(deps.root, device, owner.identity, owner.project).checkout
  );
}

async function stopTunnel(
  deps: RemoteDeps,
  identity: string | undefined,
  timeoutMs = 5_000,
): Promise<{ stopped: boolean; pid?: number; stale?: boolean }> {
  const state = readTunnelState(deps.home);
  if (state === undefined) return { stopped: false };
  if (!tunnelOwnedHere(state, deps, identity))
    return { stopped: false, pid: state.pid };
  const alive = deps.processAlive ?? defaultProcessAlive;
  if (!alive(state.pid)) {
    await removeTunnelStateFileIfCurrent(deps, state);
    return { stopped: false, pid: state.pid };
  }
  if (!supervisorIdentityVerified(state, deps))
    return { stopped: false, pid: state.pid, stale: true };
  const stopped = await stopVerifiedTunnelProcess(deps, state, timeoutMs);
  return { stopped, pid: state.pid };
}

function launchedIdentityVerified(
  deps: RemoteDeps,
  pid: number,
  launched: ProcessIdentity | undefined,
): boolean {
  const current = (deps.processIdentity ?? defaultProcessIdentity)(pid);
  if (launched?.startedAt !== undefined && launched.startedAt !== "")
    return current.startedAt === launched.startedAt;
  return current.command?.includes("remote-tunnel") === true;
}

async function stopExactLaunchedSupervisor(
  deps: RemoteDeps,
  pid: number,
  launched: ProcessIdentity | undefined,
): Promise<boolean> {
  const alive = deps.processAlive ?? defaultProcessAlive;
  if (!alive(pid)) return true;
  if (!launchedIdentityVerified(deps, pid, launched)) return false;
  if (!signalTunnelProcess(deps, pid)) return false;
  return waitForProcessExit(deps, pid, 5_000);
}

async function stopLaunchedSupervisor(
  deps: RemoteDeps,
  pid: number,
  observed: TunnelState | undefined,
  launched: ProcessIdentity | undefined,
): Promise<boolean> {
  const recorded = readTunnelState(deps.home);
  const instance =
    recorded !== undefined && recorded.pid === pid
      ? recorded
      : observed !== undefined && observed.pid === pid
        ? observed
        : undefined;
  if (instance !== undefined && (await stopTunnelInstance(deps, instance)))
    return true;
  return stopExactLaunchedSupervisor(deps, pid, launched);
}

async function waitForTunnel(
  deps: RemoteDeps,
  config: TunnelConfig,
  replaced: TunnelState | undefined,
  onLaunched?: (state: TunnelState) => void,
  onLaunchedPid?: (pid: number, identity: ProcessIdentity) => void,
): Promise<{ origin: string; pid: number }> {
  if (deps.handoff === undefined)
    throw failed(
      "UNAVAILABLE",
      "Remote tunnel launch needs the process service",
    );
  let launchedPid: number | undefined;
  let launchedIdentity: ProcessIdentity = {};
  await deps.handoff.start(
    { kind: "resolved", path: process.execPath },
    [tunnelEntrypoint()],
    {
      cwd: deps.root,
      env: tunnelEnvironment(config, deps.env),
      signal: deps.signal,
      onStarted: (pid, identity) => {
        launchedPid = pid;
        launchedIdentity =
          identity ?? (deps.processIdentity ?? defaultProcessIdentity)(pid);
        onLaunchedPid?.(pid, launchedIdentity);
      },
    },
  );
  if (launchedPid === undefined)
    throw failed(
      "UNAVAILABLE",
      "The tunnel supervisor did not report its process id",
    );
  const pid = launchedPid;
  const starting: TunnelState = {
    schema: 1,
    pid,
    transport: config.transport,
    state: "starting",
    servePort: config.servePort,
    ...(config.transport === "ssh"
      ? { origin: `http://127.0.0.1:${config.localPort ?? 0}` }
      : {}),
    ...(config.localPort === undefined ? {} : { localPort: config.localPort }),
    ...(config.destination === undefined
      ? {}
      : { destination: config.destination }),
    ...(config.sshPort === undefined ? {} : { sshPort: config.sshPort }),
    updatedAt: new Date((deps.now ?? Date.now)()).toISOString(),
    ...(launchedIdentity.startedAt === undefined
      ? {}
      : { startedAt: launchedIdentity.startedAt }),
    ...(launchedIdentity.command === undefined
      ? {}
      : { command: launchedIdentity.command }),
    ...(config.owner === undefined ? {} : { owner: config.owner }),
  };
  const published = await withTunnelStateLock(deps, (files) => {
    const current = readTunnelStateFrom(files);
    if (current?.pid === pid) return true;
    if (
      current !== undefined &&
      (replaced === undefined || !sameTunnelInstance(replaced, current))
    )
      return false;
    writeTunnelState(files, starting);
    return true;
  });
  if (!published)
    throw failed(
      "INPUT_CONFLICT",
      "Another tunnel supervisor claimed the shared tunnel state before this launch",
      "Run forge remote status in the checkout that owns the tunnel before connecting again.",
    );
  const expectedSshOrigin =
    config.transport === "ssh"
      ? `http://127.0.0.1:${config.localPort ?? 0}`
      : undefined;
  const matchesConfig = (state: TunnelState): boolean =>
    state.transport === config.transport &&
    state.servePort === config.servePort &&
    (config.transport !== "ssh" || state.localPort === config.localPort) &&
    (expectedSshOrigin === undefined || state.origin === expectedSshOrigin);
  let reportedPid: number | undefined;
  const wait = deps.wait ?? abortableSleep;
  const now = deps.now ?? Date.now;
  const deadline = now() + (deps.readyTimeoutMs ?? 30_000);
  for (;;) {
    if (deps.signal.aborted) throw cancelled();
    const state = readTunnelState(deps.home);
    if (
      state !== undefined &&
      state.pid === launchedPid &&
      matchesConfig(state) &&
      liveVerifiedTunnel(state, deps)
    ) {
      if (reportedPid !== state.pid) {
        reportedPid = state.pid;
        onLaunched?.(state);
      }
      if (state.state === "ready" && state.origin !== undefined)
        return { origin: validateStoredOrigin(state.origin), pid: state.pid };
    }
    if (now() >= deadline) {
      throw failed(
        "UNAVAILABLE",
        "The tunnel did not become ready",
        "Check the ssh or cloudflared command on this machine and that forge serve answers on the serve host.",
      );
    }
    try {
      await wait(100, deps.signal);
    } catch {
      throw cancelled();
    }
  }
}

function normalizePortFields(input: unknown): unknown {
  if (typeof input !== "object" || input === null || Array.isArray(input))
    return input;
  const fields = { ...(input as Record<string, unknown>) };
  for (const key of ["servePort", "localPort"]) {
    const value = fields[key];
    if (typeof value === "string" && /^-?\d+$/.test(value.trim()))
      fields[key] = Number(value.trim());
  }
  return fields;
}

function reusableSshTunnel(
  config: TunnelConfig,
  state: TunnelState,
  deps: RemoteDeps,
): boolean {
  if (config.transport !== "ssh" || state.transport !== "ssh") return false;
  const sshPort = config.sshPort ?? 22;
  const portMatches =
    state.sshPort === undefined ? sshPort === 22 : state.sshPort === sshPort;
  return (
    state.state === "ready" &&
    state.servePort === config.servePort &&
    state.localPort === config.localPort &&
    state.destination === config.destination &&
    portMatches &&
    state.origin === `http://127.0.0.1:${config.localPort ?? 0}` &&
    liveVerifiedTunnel(state, deps)
  );
}

async function restoreTunnelStateAfterFailure(
  deps: RemoteDeps,
  prior: TunnelState | undefined,
  launchedPid: number | undefined,
): Promise<void> {
  if (deps.home === undefined || deps.home === "") return;
  try {
    await withTunnelStateLock(deps, (files) => {
      const current = readTunnelStateFrom(files);
      if (current !== undefined) {
        if (launchedPid === undefined || current.pid !== launchedPid) return;
        if (prior !== undefined) {
          writeTunnelState(files, prior);
          return;
        }
        try {
          removeDurable(tunnelStatePath(deps.home ?? ""));
        } catch (error) {
          if (errorCode(error) !== "ENOENT") throw error;
        }
        return;
      }
      if (prior !== undefined) writeTunnelState(files, prior);
    });
  } catch {
    return;
  }
}

interface RemoteService {
  connect(input: unknown): Promise<RemoteConnectResult>;
  status(input: unknown): Promise<RemoteStatusResult>;
  disconnect(input: unknown): Promise<RemoteDisconnectResult>;
}

export function createRemote(deps: RemoteDeps): RemoteService {
  const now = deps.now ?? Date.now;
  const healthCheck = deps.healthCheck ?? defaultRemoteHealthCheck;
  const openAuthority = deps.openAuthority ?? openAuthorityLock;

  async function connect(input: unknown): Promise<RemoteConnectResult> {
    const normalized = normalizePortFields(input);
    if (validateWithSchema(CONNECT_SCHEMA, normalized).length > 0)
      throw new ForgeFailure({
        code: "INPUT_INVALID",
        message:
          "Invalid input for remote.connect: expected a url plus --token-stdin or --token-file, and optional --project, --insecure, --serve-port and --local-port",
        retry: "never",
      });
    const given = normalized as {
      url: string;
      project?: string;
      tokenStdin?: boolean;
      tokenFile?: string;
      insecure?: boolean;
      servePort?: number;
      localPort?: number;
    };
    if (deps.signal.aborted) throw cancelled();
    const manifest = readProjectManifest(deps.root);
    if (manifest === undefined)
      throw new ForgeFailure({
        code: "CONTEXT_MISSING",
        message:
          "This checkout has no project identity (.forge/project.json); remote connect never creates one.",
        missing: ["project"],
        retry: "never",
        repair: "Run forge project init, commit the file, then connect.",
      });
    const token = await readToken(given, deps);
    const tokenId = TOKEN.exec(token)?.[1] ?? "";
    const resolved = await resolveRemote(
      given.url,
      {
        ...(given.insecure === undefined ? {} : { insecure: given.insecure }),
        ...(given.servePort === undefined
          ? {}
          : { servePort: given.servePort }),
        ...(given.localPort === undefined
          ? {}
          : { localPort: given.localPort }),
      },
      deps,
    );
    if (resolved.tunnel !== undefined) {
      const name = resolved.tunnel.transport;
      if (deps.process === undefined)
        throw failed(
          "UNAVAILABLE",
          `Remote connect needs the process service to run ${name}`,
        );
      const env = Object.fromEntries(
        Object.entries(deps.env).filter(
          (e): e is [string, string] => e[1] !== undefined,
        ),
      );
      if (deps.process.resolve(name, env).kind !== "resolved")
        throw failed(
          "UNAVAILABLE",
          `The ${name} command is unavailable on this machine`,
          name === "ssh"
            ? "Install an OpenSSH client, or connect with a direct or tailnet URL."
            : "Install cloudflared, or connect with a direct URL.",
        );
    }
    const files = openCloudFiles(deps.home, deps.security);
    const store = credentialStore(files);
    const bindingBefore = readBinding(deps.root);
    const project =
      given.project ??
      (bindingBefore?.identity === manifest.id
        ? bindingBefore.project
        : undefined);
    if (project === undefined)
      throw invalidInput(
        "--project is required for the first remote connect to this checkout",
      );
    validateProject(project);
    const local = localDeviceId(deps);
    const owner = tunnelOwner(
      deps.root,
      wireDeviceId(local),
      manifest.id,
      project,
    );
    const requestedTunnel =
      resolved.tunnel === undefined ? undefined : { ...resolved.tunnel, owner };
    if (resolved.origin !== undefined) {
      resolveTarget(
        { origin: resolved.origin, project },
        manifest.id,
        bindingBefore,
        store.associations(manifest.id),
      );
    } else {
      const associations = store.associations(manifest.id);
      if (associations.length > 1)
        throw failed(
          "INPUT_CONFLICT",
          "The saved cloud credentials and the binding name different servers or projects",
        );
      if (bindingBefore !== undefined && bindingBefore.identity !== manifest.id)
        throw failed(
          "INPUT_CONFLICT",
          `${BINDING_PATH} belongs to a different project identity`,
        );
      const established =
        bindingBefore ??
        (associations.length === 1 ? associations[0] : undefined);
      if (established !== undefined) {
        if (
          established.project !== project ||
          !isEphemeralTunnelOrigin(established.origin)
        )
          throw failed(
            "INPUT_CONFLICT",
            "This project is already bound to another Forge cloud origin or project",
          );
      }
    }
    const expiresAt = new Date(now() + 90 * DAY_MS).toISOString();
    let launchedState: TunnelState | undefined;
    let launchedPid: number | undefined;
    let launchedIdentity: ProcessIdentity | undefined;
    let priorTunnel: TunnelState | undefined;
    let priorRetired = false;
    let committed = false;
    let launchAttempted = false;
    const authority = await openAuthority(deps.root);
    let exit: ReturnType<AuthorityLock["enter"]> | undefined;
    let outcome!: RemoteConnectResult;
    let failure: unknown;
    let failedConnect = false;
    let cleanupFailure: ForgeFailure | undefined;
    try {
      exit = authority.enter(() => {
        if (deps.signal.aborted) throw cancelled();
        if (readProjectManifest(deps.root)?.id !== manifest.id)
          throw failed(
            "INPUT_CONFLICT",
            "The project identity changed during remote connect.",
          );
      });
      priorTunnel = readTunnelState(deps.home);
      let origin = resolved.origin;
      let supervisorPid: number | undefined;
      if (requestedTunnel !== undefined) {
        const alive = deps.processAlive ?? defaultProcessAlive;
        const priorAlive = priorTunnel !== undefined && alive(priorTunnel.pid);
        const priorVerified =
          priorTunnel !== undefined &&
          priorAlive &&
          supervisorIdentityVerified(priorTunnel, deps);
        if (priorTunnel !== undefined && priorAlive && !priorVerified)
          throw failed(
            "UNAVAILABLE",
            "The recorded tunnel supervisor cannot be positively verified, so remote connect will not replace it",
            "Confirm the recorded process is the Forge tunnel supervisor, stop it, then connect again.",
          );
        if (
          priorTunnel !== undefined &&
          priorVerified &&
          !tunnelOwnedBy(priorTunnel, owner)
        )
          throw failed(
            "INPUT_CONFLICT",
            "The recorded tunnel belongs to another checkout or an older Forge version; remote connect will not stop or replace it",
            "Run forge remote disconnect in the checkout that created the tunnel, or connect directly without replacing it.",
          );
        if (priorTunnel !== undefined && !priorAlive) {
          await removeTunnelStateFileIfCurrent(deps, priorTunnel);
          priorTunnel = undefined;
        }
        const reuse =
          priorTunnel !== undefined &&
          tunnelOwnedBy(priorTunnel, owner) &&
          reusableSshTunnel(requestedTunnel, priorTunnel, deps);
        if (reuse && priorTunnel !== undefined) {
          origin = validateStoredOrigin(
            priorTunnel.origin ??
              `http://127.0.0.1:${requestedTunnel.localPort ?? 0}`,
          );
          supervisorPid = priorTunnel.pid;
        } else {
          if (
            priorTunnel !== undefined &&
            priorTunnel.transport === "ssh" &&
            requestedTunnel.transport === "ssh" &&
            priorTunnel.localPort === requestedTunnel.localPort &&
            liveVerifiedTunnel(priorTunnel, deps)
          )
            throw failed(
              "UNAVAILABLE",
              "The previous tunnel supervisor already uses the requested local port",
              "Choose a different --local-port, or run forge remote disconnect first.",
            );
          launchAttempted = true;
          const ready = await waitForTunnel(
            deps,
            requestedTunnel,
            priorTunnel,
            (state) => {
              launchedState = state;
            },
            (pid, identity) => {
              launchedPid = pid;
              launchedIdentity = identity;
            },
          );
          origin = ready.origin;
          supervisorPid = ready.pid;
        }
      }
      if (origin === undefined)
        throw failed("UNAVAILABLE", "The remote target gave no origin");
      const healthy = await healthCheck(origin, deps.signal).catch(() => false);
      if (!healthy)
        throw failed(
          "UNAVAILABLE",
          "The remote server did not answer its health check",
          "Start forge serve on the remote host and check the address and port.",
        );
      if (
        origin.startsWith("http://") &&
        !isPrivateOriginHost(new URL(origin).hostname)
      )
        throw invalidInput(
          "A plain HTTP origin on a non-private host cannot be stored in the project binding; use an HTTPS origin or a private, loopback or ts.net address",
        );
      if (
        requestedTunnel !== undefined &&
        priorTunnel !== undefined &&
        supervisorPid !== priorTunnel.pid
      ) {
        const retired = await stopTunnelInstance(deps, priorTunnel).catch(
          () => false,
        );
        if (!retired)
          throw failed(
            "UNAVAILABLE",
            "The previous tunnel supervisor could not be stopped, so the replacement tunnel was not committed",
            "Run forge remote disconnect in this checkout, or stop the verified supervisor and connect again.",
          );
        priorRetired = true;
      }
      const target = resolveTarget(
        { origin, project },
        manifest.id,
        readBinding(deps.root),
        store.associations(manifest.id),
      );
      const saved = await store.save(
        {
          ...target,
          identity: manifest.id,
          localDevice: local,
          id: tokenId,
          token,
          device: wireDeviceId(local),
          expiresAt,
        },
        () =>
          writeTunnelBinding(deps.root, {
            schema: 1,
            identity: manifest.id,
            ...target,
          }),
        () =>
          authority.enter(() => {
            if (deps.signal.aborted) throw cancelled();
            if (readProjectManifest(deps.root)?.id !== manifest.id)
              throw failed(
                "INPUT_CONFLICT",
                "The project identity changed during remote connect.",
              );
            resolveTarget(target, manifest.id, readBinding(deps.root), []);
          }),
      );
      committed = true;
      outcome = {
        origin: target.origin,
        project: target.project,
        device: wireDeviceId(local),
        tokenId,
        expiresAt,
        binding: saved,
        transport: resolved.transport,
        ...(supervisorPid === undefined ? {} : { supervisorPid }),
        ...(resolved.guidance === undefined
          ? {}
          : { guidance: resolved.guidance }),
        ...(resolved.tailscaleAddress === undefined
          ? {}
          : { tailscaleAddress: resolved.tailscaleAddress }),
      };
    } catch (error) {
      failedConnect = true;
      failure = error;
    } finally {
      if (!committed) {
        const cleanupDeps = {
          ...deps,
          signal: AbortSignal.timeout(5_000),
        };
        let cleaned = true;
        if (launchedState !== undefined)
          cleaned = await stopLaunchedSupervisor(
            cleanupDeps,
            launchedState.pid,
            launchedState,
            launchedIdentity,
          ).catch(() => false);
        else if (launchedPid !== undefined)
          cleaned = await stopLaunchedSupervisor(
            cleanupDeps,
            launchedPid,
            undefined,
            launchedIdentity,
          ).catch(() => false);
        if (launchAttempted && cleaned)
          await restoreTunnelStateAfterFailure(
            cleanupDeps,
            priorRetired ? undefined : priorTunnel,
            launchedPid,
          );
        if (launchAttempted && !cleaned && launchedPid !== undefined)
          cleanupFailure = failed(
            "UNAVAILABLE",
            "The replacement tunnel could not be confirmed stopped after the connect failure, so the prior tunnel record was not restored",
            "Run forge remote disconnect in this checkout after verifying the replacement supervisor, then connect again.",
          );
      }
      exit?.();
      authority.close();
    }
    if (cleanupFailure !== undefined) throw cleanupFailure;
    if (failedConnect) throw failure;
    return outcome;
  }

  async function status(input: unknown): Promise<RemoteStatusResult> {
    await Promise.resolve();
    if (validateWithSchema(EMPTY_SCHEMA, input).length > 0)
      throw invalidInput("Invalid input for remote.status: expected {}");
    const device = knownWireDevice(deps);
    const binding = readBinding(deps.root);
    if (binding === undefined)
      return {
        status: "not-connected",
        ...(device === undefined ? {} : { device }),
      };
    const state = readTunnelState(deps.home);
    const alive =
      state !== undefined &&
      tunnelOwnedHere(state, deps, binding.identity) &&
      (deps.processAlive ?? defaultProcessAlive)(state.pid);
    const credential = credentialStore(
      openCloudFiles(deps.home, deps.security),
    ).lookup(
      {
        origin: binding.origin,
        identity: binding.identity,
        project: binding.project,
      },
      now(),
    );
    const degraded =
      alive &&
      state !== undefined &&
      state.origin !== undefined &&
      state.origin !== binding.origin;
    const transport =
      alive && state.origin === binding.origin
        ? state.transport === "ssh" || state.transport === "cloudflared"
          ? state.transport
          : undefined
        : undefined;
    return {
      status: "connected",
      origin: binding.origin,
      project: binding.project,
      ...(device === undefined ? {} : { device }),
      ...(credential === undefined
        ? {}
        : { tokenId: credential.id, expiresAt: credential.expiresAt }),
      ...(transport === undefined ? {} : { transport }),
      ...(alive && state !== undefined
        ? {
            supervisorPid: state.pid,
            tunnelState: degraded ? "degraded" : state.state,
          }
        : {}),
    };
  }

  async function disconnect(input: unknown): Promise<RemoteDisconnectResult> {
    if (validateWithSchema(EMPTY_SCHEMA, input).length > 0)
      throw invalidInput("Invalid input for remote.disconnect: expected {}");
    if (deps.signal.aborted) throw cancelled();
    const snapshot = readBindingSnapshot(deps.root);
    const manifest = readProjectManifest(deps.root);
    if (snapshot !== undefined && manifest === undefined)
      throw new ForgeFailure({
        code: "CONTEXT_MISSING",
        message:
          "This checkout has no project identity (.forge/project.json); remote disconnect needs it to find the credential.",
        missing: ["project"],
        retry: "never",
      });
    if (
      snapshot !== undefined &&
      manifest !== undefined &&
      snapshot.binding.identity !== manifest.id
    )
      throw failed(
        "INPUT_CONFLICT",
        ".forge/cloud.json belongs to a different project identity",
      );
    const identity = manifest?.id ?? snapshot?.binding.identity;
    const authority = await openAuthority(deps.root);
    try {
      const exit = authority.enter(() => {
        if (deps.signal.aborted) throw cancelled();
        const current = readBindingSnapshot(deps.root);
        if (snapshot === undefined) {
          if (current !== undefined)
            throw failed(
              "INPUT_CONFLICT",
              `${BINDING_PATH} changed since it was read, so it was not removed`,
            );
          return;
        }
        if (current === undefined)
          throw failed(
            "INPUT_CONFLICT",
            `${BINDING_PATH} changed since it was read, so it was not removed`,
          );
        checkBindingBytes(deps.root, snapshot.bytes);
      });
      try {
        const { stopped: tunnelStopped } = await stopTunnel(deps, identity);
        exit.verify?.();
        if (deps.signal.aborted) throw cancelled();
        if (snapshot !== undefined)
          checkBindingBytes(deps.root, snapshot.bytes);
        if (snapshot === undefined) {
          const tokenId =
            identity === undefined
              ? undefined
              : await credentialStore(
                  openCloudFiles(deps.home, deps.security),
                ).removeByIdentity(identity);
          return {
            status: "not-connected",
            tunnelStopped,
            ...(tokenId === undefined ? {} : { tokenId }),
          };
        }
        const store = credentialStore(openCloudFiles(deps.home, deps.security));
        const { binding, bytes } = snapshot;
        const checkActive = (): void => {
          if (deps.signal.aborted) throw cancelled();
        };
        const step = (tokenId: string | undefined, run: () => void): void => {
          try {
            run();
          } catch (error) {
            if (!(error instanceof ForgeFailure) || tokenId === undefined)
              throw error;
            throw new ForgeFailure({ ...error.error, observed: { tokenId } });
          }
        };
        const tokenId = await store.remove(binding, {
          checkActive,
          checkBinding: (id) =>
            step(id, () => checkBindingBytes(deps.root, bytes)),
          removeBinding: (id) =>
            step(id, () => removeBinding(deps.root, bytes)),
        });
        return {
          status: "disconnected",
          origin: binding.origin,
          project: binding.project,
          ...(tokenId === undefined ? {} : { tokenId }),
          tunnelStopped,
        };
      } finally {
        exit();
      }
    } finally {
      authority.close();
    }
  }

  return { connect, status, disconnect };
}
