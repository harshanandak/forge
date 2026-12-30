import {
  type PrivateLocation,
  deviceRootOverride,
  privateLocation,
  privateRoot,
} from "../adapters/fs/private-location.ts";
import { createHash, randomUUID, createPublicKey, sign } from "node:crypto";
import { lookup } from "node:dns/promises";
import { createServer, isIP } from "node:net";
import { isAbsolute, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import {
  nodeDeviceIdentity,
  type DeviceFileChecks,
} from "../adapters/fs/device-identity.ts";
import {
  entryKind,
  listBoundedEntries,
  realpath,
} from "../adapters/fs/index.ts";
import { envValue } from "../adapters/process/env.ts";
import {
  createProcessPort,
  processCommandLine,
  processStartTime,
} from "../adapters/process/index.ts";
import { cloudCommandPolicy } from "./cloud-state-client.ts";
import { createCloudHttp } from "../adapters/http/index.ts";
import {
  isPrivateOriginHost,
  validateProject,
  validateRemoteOrigin,
  validateStoredOrigin,
} from "../adapters/http/origin.ts";
import { openAuthorityLock } from "../adapters/store-sqlite/authority-lock.ts";
import { ForgeFailure } from "../contract/failure.ts";
import { isLoginSession } from "../contract/login-session.ts";
import { validateWithSchema } from "../contract/schema.ts";
import type { CloudFetch } from "../ports/cloud-http.ts";
import type {
  RemoteConnectResult,
  RemoteDisconnectResult,
  RemoteMigrateResult,
  RemoteMovePreview,
  RemoteStatusResult,
  RemoteTransport,
} from "../ports/cloud-login.ts";
import type { ProcessHandoffPort } from "../ports/process-handoff.ts";
import type { ProcessPort } from "../ports/process.ts";
import type { ForgeHandleStore } from "../ports/secret-provider.ts";
import type { Unavailable } from "../generated/types.ts";
import {
  BINDING_PATH,
  LOCAL_BINDING_PATH,
  bindingFor,
  checkBindingBytes,
  isDeviceOrigin,
  isEphemeralTunnelOrigin,
  openCloudFiles,
  readBinding,
  readBindingSnapshot,
  moveBinding,
  readRemovableBinding,
  removeBinding,
  resolveTarget,
  writeTunnelBinding,
  type CredentialKey,
  type DeviceCredential,
} from "./cloud-profile.ts";
import { attendedSession, type TerminalSession } from "./approval.ts";
import { recordCheckout, usedByOtherCheckout } from "./connected-checkouts.ts";
import { cloudCredentialStoreFor } from "./cloud-credential-store.ts";
import { createCloudLeaseClient } from "./cloud-state-client.ts";
import { migrateCloudToServe } from "./remote-migrate.ts";
import { migrationLocalSwitchFailure } from "./remote-migrate-local.ts";
import {
  migrationJournal,
  removeMigrationJournal,
} from "./remote-migrate-journal.ts";
import { previewRemoteMove } from "./remote-move-preview.ts";
import { mintServeDevice } from "./serve-device.ts";
import { sessionIdentity } from "./identity.ts";
import { readProjectManifest } from "./project-manifest.ts";
import { projectAuthorityRoots } from "./providers.ts";
import { excludeStore } from "./store-exclude.ts";
import { wireDeviceId } from "./wire-device.ts";

export const REMOTE_TUNNEL_ENV = "FORGE_REMOTE_TUNNEL";
export const LEGACY_SHARED_TUNNEL_FILE = "remote-tunnel.json";
const CHECKOUT_TUNNEL_FILE = /^remote-tunnel\.[a-p]{32}\.[ab]\.json$/;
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
const END_TUNNEL_YOURSELF =
  "Check that process, end it yourself if it is a Forge tunnel, then run forge remote disconnect again.";
const TOKEN = /^fct_([0-9a-f]{16})\.[A-Za-z0-9_-]{43}$/;
const STATUS_NOT_CHECKED =
  "This shows what is saved on this device. Forge did not contact the server. To check the connection, run forge issue list.";
const DEFAULT_SERVE_PORT = 8787;
const UNOPENED_QUICK_TUNNEL = "https://unopened.trycloudflare.com";
const QUICK_TUNNEL_URL = /https:\/\/[a-z0-9][a-z0-9-]*\.trycloudflare\.com/;
export const TAILSCALE_DNS_TIMEOUT_MS = 1500;

const CONNECT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["url"],
  properties: {
    url: { type: "string", minLength: 1, maxLength: 500 },
    project: { type: "string", minLength: 1, maxLength: 64 },
    expiresAt: { type: "string" },
    request: { type: "boolean" },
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

const MIGRATE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["url", "sourceAdminTokenFile", "targetAdminTokenFile"],
  properties: {
    url: { type: "string", minLength: 1, maxLength: 500 },
    project: { type: "string", minLength: 1, maxLength: 64 },
    sourceAdminTokenFile: { type: "string", minLength: 1, maxLength: 500 },
    targetAdminTokenFile: { type: "string", minLength: 1, maxLength: 500 },
    insecure: { type: "boolean" },
    preview: { type: "boolean" },
  },
} as const;

export type TunnelTransport = "ssh" | "cloudflared";

export interface TunnelConfig {
  readonly transport: TunnelTransport;
  readonly destination?: string;
  readonly sshPort?: number;
  readonly localPort?: number;
  readonly servePort: number;
  readonly home: string;
  readonly cwd: string;
  readonly stateFile?: string;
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
  readonly updatedAt: string;
  readonly startedAt?: string;
  readonly command?: string;
}

export interface ProcessIdentity {
  readonly startedAt?: string;
  readonly command?: string;
}

export interface RemoteDeps {
  readonly root: string;
  readonly home: string | undefined;
  readonly deviceRoot: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly terminal?: NonNullable<TerminalSession["terminal"]>;
  readonly signal: AbortSignal;
  readonly fetch?: CloudFetch;
  readonly now?: () => number;
  readonly monotonicNow?: () => number;
  readonly wait?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly security?: DeviceFileChecks;
  readonly process?: ProcessPort;
  readonly platform?: NodeJS.Platform;
  readonly handles?: ForgeHandleStore | Unavailable;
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
  readonly progress?: (line: string) => void;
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
  "ProgramData",
  "FORGE_DEVICE_ROOT",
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
  const deviceRoot = deviceRootOverride(env);
  if (deviceRoot !== undefined) env.FORGE_DEVICE_ROOT = resolvePath(deviceRoot);
  else delete env.FORGE_DEVICE_ROOT;
  env[REMOTE_TUNNEL_ENV] = JSON.stringify({ schema: 1, ...config });
  return env;
}

export function readTunnelConfig(
  env: Readonly<Record<string, string | undefined>>,
): (TunnelConfig & { readonly stateFile: string }) | undefined {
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
      f.cwd === "" ||
      typeof f.stateFile !== "string" ||
      !CHECKOUT_TUNNEL_FILE.test(f.stateFile)
    )
      return undefined;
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
        stateFile: f.stateFile,
      };
    }
    return {
      transport: "cloudflared",
      servePort,
      home: f.home,
      cwd: f.cwd,
      stateFile: f.stateFile,
    };
  } catch {
    return undefined;
  }
}

export function checkoutTunnelFiles(root: string): readonly [string, string] {
  let checkout: string;
  try {
    checkout = realpath(root);
  } catch {
    checkout = resolvePath(root);
  }
  const key = createHash("sha256")
    .update(checkout)
    .digest("hex")
    .slice(0, 32)
    .replace(/\d/g, (digit) => "ghijklmnop".charAt(Number(digit)));
  return [`remote-tunnel.${key}.a.json`, `remote-tunnel.${key}.b.json`];
}

export function writeTunnelStateFile(
  home: PrivateLocation,
  file: string,
  state: TunnelState,
): void {
  openCloudFiles(home).write(file, `${JSON.stringify(state)}\n`);
}

export function readTunnelState(
  home: PrivateLocation | undefined,
  file: string,
): TunnelState | undefined {
  if (home === undefined || home === "") return undefined;
  try {
    const text = openCloudFiles(home).read(file);
    if (text === undefined) return undefined;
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
      updatedAt: typeof f.updatedAt === "string" ? f.updatedAt : "",
      ...(typeof f.startedAt === "string" && f.startedAt !== ""
        ? { startedAt: f.startedAt }
        : {}),
      ...(typeof f.command === "string" && f.command !== ""
        ? { command: f.command }
        : {}),
    };
  } catch {
    return undefined;
  }
}

function remoteLocation(deps: RemoteDeps) {
  return privateLocation(deps.env, deps.home);
}

function removeTunnelRecord(deps: RemoteDeps, record: TunnelRecord): void {
  const home = remoteLocation(deps);
  if (readTunnelState(home, record.file)?.pid !== record.pid) return;
  try {
    openCloudFiles(home).remove(record.file);
  } catch {
    return;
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
  readonly writeState: (state: TunnelState) => void;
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
  const write = (state: string): void => {
    const startedAt = (deps.processStartTime ?? processStartTime)(process.pid);
    deps.writeState({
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
      updatedAt: new Date(now()).toISOString(),
      ...(startedAt === undefined ? {} : { startedAt }),
      ...(deps.commandLine === undefined || deps.commandLine === ""
        ? {}
        : { command: deps.commandLine }),
    });
  };
  let backoff = backoffBase;
  while (!deps.signal.aborted) {
    const resolved = deps.process.resolve(executableName, deps.env);
    if (resolved.kind !== "resolved") {
      write("backoff");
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
    write("starting");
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
    while (!exited && !deps.signal.aborted) {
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
        write("ready");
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
    if (!ready && !exited && !deps.signal.aborted) attempt.abort();
    await run;
    deps.signal.removeEventListener("abort", stopAttempt);
    if (deps.signal.aborted) break;
    write("backoff");
    try {
      await deps.wait(backoff, deps.signal);
    } catch {
      break;
    }
    backoff = Math.min(backoffMax, backoff * 2);
  }
  write("stopped");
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
  delete cleanEnv.FORGE_DEVICE_ROOT;
  let wroteState = false;
  await runTunnelSupervisor(config, {
    process: createProcessPort({ supervision: TUNNEL_SUPERVISION }),
    env: cleanEnv,
    cwd: config.cwd,
    healthCheck: defaultRemoteHealthCheck,
    wait: abortableSleep,
    writeState: (state) => {
      try {
        writeTunnelStateFile(
          privateLocation(env, config.home)!,
          config.stateFile,
          state,
        );
        wroteState = true;
      } catch (error) {
        if (!wroteState) throw error;
      }
    },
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

type TunnelRecord = ProcessIdentity & {
  readonly file: string;
  readonly pid: number;
};

function supervisorIdentityVerified(
  state: TunnelRecord,
  deps: RemoteDeps,
): boolean {
  if (state.startedAt === undefined || state.startedAt === "") return false;
  const current = (deps.processIdentity ?? defaultProcessIdentity)(state.pid);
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

function hasEnded(deps: RemoteDeps, record: TunnelRecord): boolean {
  const current = (deps.processIdentity ?? defaultProcessIdentity)(record.pid);
  if (!(deps.processAlive ?? defaultProcessAlive)(record.pid)) return true;
  if (!current.startedAt || !record.startedAt) return false;
  return current.startedAt !== record.startedAt;
}

function connectionTunnels(
  deps: RemoteDeps,
  boundOrigin: string | undefined,
): readonly (TunnelRecord & TunnelState)[] {
  const files = checkoutTunnelFiles(deps.root);
  return [...files, LEGACY_SHARED_TUNNEL_FILE].flatMap((file) => {
    const state = readTunnelState(remoteLocation(deps), file);
    return state === undefined ||
      (file === LEGACY_SHARED_TUNNEL_FILE &&
        (boundOrigin === undefined || state.origin !== boundOrigin))
      ? []
      : [{ ...state, file }];
  });
}

function heldElsewhere(deps: RemoteDeps, origin: string, bound?: string) {
  const mine = connectionTunnels(deps, bound).map(({ file }) => file);
  const listed = listBoundedEntries(
    privateRoot(remoteLocation(deps)!),
    "cloud",
    4_096,
  );
  if (listed.truncated || listed.error !== undefined) return true;
  return listed.names.some(
    (name) =>
      /^remote-tunnel\..*json$/.test(name) &&
      !mine.includes(name) &&
      (readTunnelState(remoteLocation(deps), name)?.origin ?? origin) ===
        origin,
  );
}

async function stopTunnel(
  deps: RemoteDeps,
  state: TunnelRecord,
  timeoutMs = 5_000,
): Promise<{ stopped: boolean; left?: string }> {
  const alive = deps.processAlive ?? defaultProcessAlive;
  if (hasEnded(deps, state)) {
    removeTunnelRecord(deps, state);
    if (alive(state.pid))
      reportProgress(
        deps,
        `The recorded tunnel has ended. Its process id ${state.pid} now belongs to another process, which was not stopped.`,
      );
    return { stopped: false };
  }
  if (!supervisorIdentityVerified(state, deps)) {
    const left = `Tunnel process ${state.pid} could not be verified and was not stopped. ${END_TUNNEL_YOURSELF}`;
    return { stopped: false, left };
  }
  const left = `Tunnel process ${state.pid} did not stop. ${END_TUNNEL_YOURSELF}`;
  try {
    (deps.killProcess ?? ((pid: number) => process.kill(pid, "SIGTERM")))(
      state.pid,
    );
  } catch {
    if (alive(state.pid)) return { stopped: false, left };
  }
  const wait = deps.wait ?? abortableSleep;
  const now = deps.now ?? Date.now;
  const limit = AbortSignal.timeout(timeoutMs);
  const deadline = now() + timeoutMs;
  while (now() < deadline && alive(state.pid)) {
    try {
      await wait(50, limit);
    } catch {
      break;
    }
  }
  if (alive(state.pid)) return { stopped: false, left };
  removeTunnelRecord(deps, state);
  return { stopped: true };
}

async function stopTunnels(
  deps: RemoteDeps,
  records: readonly TunnelRecord[],
): Promise<{ stopped: boolean; left: readonly string[] }> {
  const stops = await Promise.all(records.map((r) => stopTunnel(deps, r)));
  return {
    stopped: stops.some((stop) => stop.stopped),
    left: stops.flatMap(({ left }) => left ?? []),
  };
}

function reportProgress(
  deps: Pick<RemoteDeps, "progress">,
  line: string,
): void {
  if (deps.progress === undefined) process.stderr.write(`${line}\n`);
  else deps.progress(line);
}

function reportUnmatchedLegacyTunnel(
  deps: RemoteDeps,
  records: readonly TunnelRecord[],
): void {
  const file = LEGACY_SHARED_TUNNEL_FILE;
  const state = readTunnelState(remoteLocation(deps), file);
  if (state === undefined || records.some((r) => r.file === file)) return;
  if (hasEnded(deps, { ...state, file }))
    removeTunnelRecord(deps, { ...state, file });
  else
    reportProgress(
      deps,
      `An earlier Forge version recorded tunnel process ${state.pid}, which does not match this checkout's connection, so it was not stopped. Run forge remote disconnect in the checkout that opened it, or end process ${state.pid} yourself if it is that tunnel.`,
    );
}

function planTunnel(
  deps: RemoteDeps,
  config: TunnelConfig,
  boundOrigin: string | undefined,
) {
  const records = connectionTunnels(deps, boundOrigin);
  const running = records.filter((record) => !hasEnded(deps, record));
  const stateFile = checkoutTunnelFiles(deps.root).find((file) =>
    running.every((record) => record.file !== file),
  );
  if (
    stateFile === undefined ||
    (config.localPort !== undefined &&
      running.some((record) => record.localPort === config.localPort))
  )
    throw failed(
      "INPUT_CONFLICT",
      `This checkout's earlier tunnel is in the way (process ${running.map((record) => record.pid).join(", ")})`,
      "Run forge remote disconnect and end any process it names, or choose another --local-port, then connect again.",
    );
  for (const record of records)
    if (record.file === stateFile) removeTunnelRecord(deps, record);
  return {
    config: { ...config, stateFile },
    earlier: records.filter((record) => record.file !== stateFile),
  };
}

async function waitForTunnel(
  deps: RemoteDeps,
  config: TunnelConfig & { readonly stateFile: string },
  onLaunched: (record: TunnelRecord) => void,
): Promise<{ origin: string; pid: number }> {
  let launchedPid: number | undefined;
  if (deps.handoff === undefined)
    throw failed(
      "UNAVAILABLE",
      "Remote tunnel launch needs the process service",
    );
  await deps.handoff.start(
    { kind: "resolved", path: process.execPath },
    [tunnelEntrypoint()],
    {
      cwd: deps.root,
      env: tunnelEnvironment(config, deps.env),
      signal: deps.signal,
      onStarted: (pid) => {
        launchedPid = pid;
        const identity = (deps.processIdentity ?? defaultProcessIdentity)(pid);
        onLaunched({ file: config.stateFile, pid, ...identity });
      },
    },
  );
  const expectedSshOrigin =
    config.transport === "ssh"
      ? `http://127.0.0.1:${config.localPort ?? 0}`
      : undefined;
  const matchesConfig = (state: TunnelState): boolean =>
    (launchedPid === undefined || state.pid === launchedPid) &&
    state.transport === config.transport &&
    state.servePort === config.servePort &&
    (config.transport !== "ssh" || state.localPort === config.localPort) &&
    (expectedSshOrigin === undefined || state.origin === expectedSshOrigin);
  const wait = deps.wait ?? abortableSleep;
  const now = deps.now ?? Date.now;
  const deadline = now() + (deps.readyTimeoutMs ?? 30_000);
  for (;;) {
    if (deps.signal.aborted) throw cancelled();
    const state = readTunnelState(remoteLocation(deps), config.stateFile);
    if (state !== undefined && matchesConfig(state)) {
      if (state.startedAt !== undefined)
        onLaunched({ ...state, file: config.stateFile });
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

export async function keepAddressPrivate(
  deps: Pick<RemoteDeps, "root" | "env" | "process">,
  origin: string,
): Promise<string[]> {
  if (!isDeviceOrigin(origin)) return [];
  const port =
    deps.process ?? createProcessPort({ supervision: TUNNEL_SUPERVISION });
  const file = LOCAL_BINDING_PATH;
  const files = [file, ".forge/authority.lock"];
  const problem = await excludeStore(deps.root, port, deps.env, files, files);
  const notes: string[] = [];
  if (problem !== undefined)
    notes.push(
      problem.code === "STORE_TRACKED"
        ? `Git tracks a file that belongs to this device only. Run \`git rm --cached --ignore-unmatch ${files.join(" ")}\`, then commit.`
        : `Forge could not make Git ignore ${file}, which holds this device's server address. Add /${file} to the .gitignore in the project folder.`,
    );
  if (entryKind(deps.root, BINDING_PATH) !== "missing")
    notes.push(
      `This device uses ${file}. The shared ${BINDING_PATH} names another device's address or an earlier server; to remove it for the whole team, run \`git rm ${BINDING_PATH}\`, then commit.`,
    );
  return notes;
}

export function reportSharedBinding(
  deps: Pick<RemoteDeps, "root" | "progress">,
): void {
  if (entryKind(deps.root, BINDING_PATH) !== "missing")
    reportProgress(
      deps,
      `${BINDING_PATH} still names a server for this project, so this checkout does not use the local store.`,
    );
}

export function connectionRoot(root: string): string {
  const { shared } = projectAuthorityRoots(root);
  return entryKind(shared, LOCAL_BINDING_PATH) === "missing" ? root : shared;
}

interface RemoteService {
  connect(input: unknown): Promise<RemoteConnectResult>;
  status(input: unknown): Promise<RemoteStatusResult>;
  disconnect(input: unknown): Promise<RemoteDisconnectResult>;
  migrate(input: unknown): Promise<RemoteMigrateResult | RemoteMovePreview>;
}

export function readSecretFile(
  path: string,
  label: string,
  deps: RemoteDeps,
): string {
  const target = isAbsolute(path) ? path : join(deps.root, path);
  let text: string;
  try {
    if (deps.readTokenFile === undefined) throw new Error("unavailable");
    text = deps.readTokenFile(target);
  } catch {
    throw invalidInput(
      `The ${label} admin token could not be read from its private file`,
    );
  }
  const token = text.trim();
  if (token === "" || token.length > 1024 || /\s/.test(token))
    throw invalidInput(`The ${label} admin token is not a well-formed token`);
  return token;
}

export async function proveToken(
  deps: Pick<RemoteDeps, "signal" | "fetch" | "now">,
  key: CredentialKey,
  credential: DeviceCredential,
): Promise<void> {
  const client = createCloudLeaseClient({
    key,
    credentials: { lookup: () => credential },
    now: deps.now ?? Date.now,
    http: createCloudHttp({
      commandPolicy: cloudCommandPolicy,
      origin: key.origin,
      project: key.project,
      ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    }),
    signal: deps.signal,
  });
  try {
    await client.command(
      {
        requestId: randomUUID(),
        op: "issue.list",
        input: { limit: 1 },
        context: {
          actor: { kind: "human", id: "remote-connect" },
          device: { id: credential.device },
        },
      },
      (result) =>
        typeof result === "object" &&
        result !== null &&
        "items" in result &&
        Array.isArray(result.items),
    );
  } catch (error) {
    if (error instanceof ForgeFailure && error.error.code.startsWith("AUTH_"))
      throw new ForgeFailure({
        ...error.error,
        repair:
          "Nothing was saved. Mint a token for this project and device with forge serve device mint, then connect again.",
      });
    throw error;
  }
}

async function requestAccess(
  deps: RemoteDeps,
  origin: string,
  project: string,
  device: string,
) {
  const { meshIdentity } = await import("./mesh-identity.ts");
  const { readMeshNodeConfig } = await import("./mesh-config.ts");
  const key = meshIdentity(deps.deviceRoot).read();
  const name = readMeshNodeConfig(deps.deviceRoot).nodeId;
  if (!key || !name)
    throw invalidInput(
      "Run forge mesh key --name <device> before requesting access.",
    );
  const publicKey = createPublicKey(key.privateKey).export({
    format: "jwk",
  }).x!;
  const fingerprint = createHash("sha256")
    .update(Buffer.from(publicKey, "base64url"))
    .digest("hex");
  const now = deps.monotonicNow ?? (() => Math.floor(performance.now()));
  const deadline = now() + 600000;
  const post = async (action: string, body: object) => {
    const signal = AbortSignal.any([
      deps.signal,
      AbortSignal.timeout(Math.min(10000, Math.max(1, deadline - now()))),
    ]);
    const response = await (deps.fetch ?? fetch)(origin + "/device/" + action, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      redirect: "manual",
      signal,
    });
    if (response.status === 404) {
      await response.body?.cancel();
      return undefined;
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error();
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
      if ((size += chunk.length) > 4096) throw new Error();
      chunks.push(Buffer.from(chunk));
    }
    return JSON.parse(Buffer.concat(chunks).toString()) as Record<
      string,
      unknown
    >;
  };
  let message =
    "Home did not answer the request, so check the address and port and try again.";
  try {
    const pending = await post("request", {
      publicKey,
      device,
      name,
      requester: name,
      session: "local-cli",
      ttlMs: 604800000,
    });
    if (!pending)
      throw invalidInput(
        "Check the Home address and enable --device-requests " +
          project +
          " on Home before trying again.",
      );
    const { id, expiresAt } = pending;
    if (
      typeof id !== "string" ||
      !/^[\w-]{43}$/.test(id) ||
      pending.fingerprint !== fingerprint ||
      typeof expiresAt !== "number" ||
      !Number.isSafeInteger(expiresAt)
    )
      throw new Error();
    const signature = sign(
      null,
      Buffer.from(
        JSON.stringify([
          "forge/serve/device-login-renewable/v1",
          project,
          id,
          publicKey,
        ]),
      ),
      key.privateKey,
    ).toString("base64url");
    reportProgress(
      deps,
      `Device ${name}, fingerprint ${fingerprint}. On Home run forge serve device requests --data-dir <dir> --project ${project} and compare the fingerprint before running forge serve device approve --data-dir <dir> --project ${project} --id ${id} --fingerprint ${fingerprint}.`,
    );
    message =
      "The redemption reply was lost or invalid, so ask again with --request.";
    while (now() < deadline) {
      await (deps.wait ?? abortableSleep)(
        Math.min(2000, deadline - now()),
        deps.signal,
      );
      deps.signal.throwIfAborted();
      if (now() >= deadline) break;
      const reply = await post("redeem", {
        id,
        publicKey,
        signature,
        renewable: true,
      });
      if (!reply) continue;
      const { token, expiresAt } = reply;
      if (
        typeof token !== "string" ||
        !TOKEN.test(token) ||
        typeof expiresAt !== "string" ||
        !Number.isFinite(Date.parse(expiresAt))
      )
        throw new Error();
      return { token, expiresAt };
    }
    throw failed(
      "UNAVAILABLE",
      "The request expired or was denied, so check the project on Home and ask again with --request.",
    );
  } catch (error) {
    if (deps.signal.aborted)
      throw failed(
        "INVOCATION_CANCELLED",
        "Device request cancelled, run forge remote connect with --request to ask again.",
      );
    if (error instanceof ForgeFailure) throw error;
    throw failed("UNAVAILABLE", message);
  }
}

export function createRemote(deps: RemoteDeps): RemoteService {
  const now = deps.now ?? Date.now;
  const healthCheck = deps.healthCheck ?? defaultRemoteHealthCheck;

  async function connect(input: unknown): Promise<RemoteConnectResult> {
    const normalized = normalizePortFields(input);
    if (validateWithSchema(CONNECT_SCHEMA, normalized).length > 0)
      throw new ForgeFailure({
        code: "INPUT_INVALID",
        message:
          "Invalid input for remote.connect: expected a url plus --request, --token-stdin or --token-file, and optional --project, --insecure, --serve-port and --local-port",
        retry: "never",
      });
    const given = normalized as {
      url: string;
      project?: string;
      expiresAt?: string;
      request?: boolean;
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
    if (given.request) {
      if (
        given.tokenStdin ||
        given.tokenFile !== undefined ||
        given.expiresAt !== undefined ||
        given.insecure ||
        given.servePort ||
        given.localPort
      )
        throw invalidInput(
          "Use --request with only the Home address and --project.",
        );
      if (
        !URL.canParse(given.url) ||
        !/^https?:\/\//i.test(given.url) ||
        !isPrivateOriginHost(new URL(given.url).hostname)
      )
        throw invalidInput(
          "Use a private or loopback HTTP(S) Home address for --request.",
        );
    }
    if (given.expiresAt !== undefined) {
      const { meshIdentity } = await import("./mesh-identity.ts");
      if (!meshIdentity(deps.deviceRoot).read())
        throw invalidInput("Run forge mesh key --name <device> first.");
      if (!(Date.parse(given.expiresAt) > now()))
        throw invalidInput("Provide the future expiry from the keyed mint.");
    }
    const supplied = given.request ? undefined : await readToken(given, deps);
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
    const files = openCloudFiles(remoteLocation(deps), deps.security);
    const store = cloudCredentialStoreFor(files, deps);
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
    if (resolved.origin !== undefined) {
      resolveTarget(
        { origin: resolved.origin, project },
        manifest.id,
        bindingFor(deps.root, resolved.origin),
        store.associations(manifest.id),
      );
    } else {
      const associations = store
        .associations(manifest.id)
        .filter(
          (a) => a.project !== project || !isEphemeralTunnelOrigin(a.origin),
        );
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
        bindingFor(deps.root, UNOPENED_QUICK_TUNNEL) ??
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
    const earlier = bindingBefore?.origin;
    const openedEarlier = connectionTunnels(deps, earlier).some(
      ({ origin, transport }) =>
        origin === earlier ||
        (transport === "cloudflared" && earlier?.startsWith("https:")),
    );
    const tunnel =
      resolved.tunnel &&
      planTunnel(deps, resolved.tunnel, bindingBefore?.origin);
    let launched: TunnelRecord | undefined;
    let bound = false;
    try {
      let origin = resolved.origin;
      let supervisorPid: number | undefined;
      if (tunnel !== undefined) {
        const ready = await waitForTunnel(deps, tunnel.config, (record) => {
          launched = record;
        });
        origin = ready.origin;
        supervisorPid = ready.pid;
      }
      if (origin === undefined)
        throw failed("UNAVAILABLE", "The remote target gave no origin");
      const requested = given.request
        ? await requestAccess(deps, origin, project, wireDeviceId(local))
        : undefined;
      const token = supplied ?? requested!.token;
      const tokenId = TOKEN.exec(token)?.[1] ?? "";
      const expiresAt = requested?.expiresAt ?? given.expiresAt;
      if (
        !requested &&
        !(await healthCheck(origin, deps.signal).catch(() => false))
      )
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
      const target = resolveTarget(
        { origin, project },
        manifest.id,
        bindingFor(deps.root, origin),
        store.associations(manifest.id),
      );
      const key = { ...target, identity: manifest.id };
      const credential = { id: tokenId, token, device: wireDeviceId(local) };
      if (expiresAt)
        Object.assign(credential, {
          expiresAt: new Date(expiresAt).toISOString(),
          renewal: { since: now() },
        });
      const before = await store.snapshot?.(key, credential.device, tokenId);
      await proveToken(deps, key, credential);
      const notes = await keepAddressPrivate(deps, target.origin);
      const authority = await openAuthorityLock(deps.root);
      let saved: "created" | "unchanged";
      try {
        saved = await store.save(
          { ...key, localDevice: local, ...credential },
          () => {
            recordCheckout(files, deps.root);
            return writeTunnelBinding(deps.root, {
              schema: 1,
              identity: manifest.id,
              ...target,
            });
          },
          () =>
            authority.enter(() => {
              if (deps.signal.aborted) throw cancelled();
              if (readProjectManifest(deps.root)?.id !== manifest.id)
                throw failed(
                  "INPUT_CONFLICT",
                  "The project identity changed during remote connect.",
                );
              const agreed = bindingFor(deps.root, target.origin);
              resolveTarget(target, manifest.id, agreed, []);
            }),
          (old) =>
            openedEarlier &&
            old === earlier &&
            !heldElsewhere(deps, old, earlier),
          undefined,
          false,
          undefined,
          attendedSession(deps),
          before,
          bindingBefore !== undefined,
        );
      } finally {
        authority.close();
      }
      bound = true;
      const { left } = await stopTunnels(deps, tunnel?.earlier ?? []);
      const guidance = [resolved.guidance ?? [], notes, left].flat();
      return {
        origin: target.origin,
        project: target.project,
        device: credential.device,
        tokenId,
        binding: saved,
        transport: resolved.transport,
        ...(supervisorPid === undefined ? {} : { supervisorPid }),
        ...(left.length ? { tunnelsLeft: left.length } : {}),
        ...(guidance.length === 0 ? {} : { guidance: guidance.join(" ") }),
        ...(resolved.tailscaleAddress === undefined
          ? {}
          : { tailscaleAddress: resolved.tailscaleAddress }),
      };
    } finally {
      if (!bound && launched !== undefined) {
        const { left } = await stopTunnel(deps, launched);
        if (left !== undefined) reportProgress(deps, left);
      }
    }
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
    const running = connectionTunnels(deps, binding.origin).filter(
      (record) => !hasEnded(deps, record),
    );
    const state =
      running.find((record) => record.origin === binding.origin) ?? running[0];
    const alive = state !== undefined;
    const credential = cloudCredentialStoreFor(
      openCloudFiles(remoteLocation(deps), deps.security),
      deps,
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
      status: "configured",
      message: STATUS_NOT_CHECKED,
      origin: binding.origin,
      project: binding.project,
      ...(device === undefined ? {} : { device }),
      ...(credential === undefined
        ? {}
        : {
            tokenId: credential.id,
            ...(credential.expiresAt === undefined
              ? {}
              : { expiresAt: credential.expiresAt }),
          }),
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
    const remaining: string[] = [];
    const observed = await removeConnection(input, remaining);
    if (remaining.length === 0) return observed;
    throw new ForgeFailure({
      code: "UNAVAILABLE",
      message: `This checkout is disconnected, but its tunnel remains. ${remaining.join(" ")}`,
      retry: "never",
      observed,
    });
  }

  async function removeConnection(
    input: unknown,
    remaining: string[],
  ): Promise<RemoteDisconnectResult> {
    if (validateWithSchema(EMPTY_SCHEMA, input).length > 0)
      throw invalidInput("Invalid input for remote.disconnect: expected {}");
    if (deps.signal.aborted) throw cancelled();
    const snapshot = readRemovableBinding(deps.root);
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
        `${snapshot.path} belongs to a different project identity`,
      );
    const stop = async (): Promise<boolean> => {
      const records = connectionTunnels(deps, snapshot?.binding.origin);
      reportUnmatchedLegacyTunnel(deps, records);
      const { stopped, left } = await stopTunnels(deps, records);
      remaining.push(...left);
      return stopped;
    };
    const notConnected = (tunnelStopped: boolean): RemoteDisconnectResult => {
      reportProgress(
        deps,
        manifest === undefined
          ? "This checkout has no binding. No saved login was removed. To remove all saved logins for this project on this device, restore .forge/project.json here first, then run forge auth logout."
          : "This checkout has no binding. No saved login was removed. If no checkout needs this project's logins, run forge auth logout to remove them all on this device.",
      );
      return { status: "not-connected", tunnelStopped };
    };
    if (snapshot === undefined && manifest === undefined)
      return notConnected(await stop());
    const identity = manifest?.id ?? snapshot!.binding.identity;
    const authority = await openAuthorityLock(deps.root);
    try {
      const exit = authority.enter(() => {
        if (deps.signal.aborted) throw cancelled();
        const current = readRemovableBinding(deps.root);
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
        const tunnelStopped = await stop();
        exit.verify?.();
        if (deps.signal.aborted) throw cancelled();
        if (snapshot === undefined) return notConnected(tunnelStopped);
        checkBindingBytes(deps.root, snapshot.bytes);
        const files = openCloudFiles(remoteLocation(deps), deps.security);
        const store = cloudCredentialStoreFor(files, deps);
        const usedElsewhere = (origin: string) =>
          heldElsewhere(deps, origin, origin) ||
          usedByOtherCheckout(files, deps.root, { origin, identity });
        const checkActive = (): void => {
          if (deps.signal.aborted) throw cancelled();
        };

        const { binding, bytes } = snapshot;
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
          usedElsewhere: () => usedElsewhere(binding.origin),
          checkBinding: (id) =>
            step(id, () => checkBindingBytes(deps.root, bytes)),
          removeBinding: (id) =>
            step(id, () => removeBinding(deps.root, bytes)),
        });
        reportSharedBinding(deps);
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

  async function migrate(
    input: unknown,
  ): Promise<RemoteMigrateResult | RemoteMovePreview> {
    if (validateWithSchema(MIGRATE_SCHEMA, input).length > 0)
      throw invalidInput(
        "Invalid input for remote.migrate: expected a url, --source-admin-token-file, --target-admin-token-file, and optional --project and --insecure",
      );
    if (deps.signal.aborted) throw cancelled();
    const given = input as {
      readonly url: string;
      readonly project?: string;
      readonly sourceAdminTokenFile: string;
      readonly targetAdminTokenFile: string;
      readonly insecure?: boolean;
      readonly preview?: boolean;
    };
    const session = sessionIdentity(deps.env, "local-cli");
    if (!isLoginSession(session))
      throw invalidInput(
        "FORGE_SESSION must be a nonsecret ASCII identifier of up to 200 characters.",
      );
    const manifest = readProjectManifest(deps.root);
    if (manifest === undefined)
      throw failed(
        "CONTEXT_MISSING",
        "This checkout has no project identity (.forge/project.json); remote migrate never creates one.",
      );
    const sourceSnapshot = readBindingSnapshot(deps.root);
    if (sourceSnapshot === undefined)
      throw failed(
        "CONTEXT_MISSING",
        "This checkout is not bound to a Forge Cloud project; run forge auth login first.",
      );
    const source = sourceSnapshot.binding;
    if (source.identity !== manifest.id)
      throw failed(
        "INPUT_CONFLICT",
        `${BINDING_PATH} belongs to a different project identity`,
      );
    const project = given.project ?? source.project;
    validateProject(project);
    const resolved = await resolveRemote(
      given.url,
      { ...(given.insecure === undefined ? {} : { insecure: given.insecure }) },
      deps,
    );
    if (resolved.tunnel !== undefined || resolved.origin === undefined)
      throw invalidInput(
        "remote migrate needs a direct http(s) or tailscale URL",
      );
    if (
      resolved.origin.startsWith("http://") &&
      !isPrivateOriginHost(new URL(resolved.origin).hostname)
    )
      throw invalidInput(
        "A plain HTTP origin on a non-private host cannot be stored in the project binding; use an HTTPS origin or a private, loopback or ts.net address",
      );
    const sourceAdminToken = readSecretFile(
      given.sourceAdminTokenFile,
      "source",
      deps,
    );
    const targetAdminToken = readSecretFile(
      given.targetAdminTokenFile,
      "target",
      deps,
    );
    const fetcher =
      deps.fetch === undefined ? fetch : (deps.fetch as typeof fetch);
    const target = { identity: manifest.id, origin: resolved.origin, project };
    if (given.preview === true)
      return previewRemoteMove({
        checkout: source,
        source: { ...source, adminToken: sourceAdminToken },
        target: { ...target, adminToken: targetAdminToken },
        fetch: fetcher,
        signal: deps.signal,
        journal: migrationJournal(deps.root),
      });
    const local = localDeviceId(deps);
    const device = wireDeviceId(local);
    const store = cloudCredentialStoreFor(
      openCloudFiles(remoteLocation(deps), deps.security),
      deps,
    );
    const checkSource = (): void => {
      if (deps.signal.aborted) throw cancelled();
      if (readProjectManifest(deps.root)?.id !== manifest.id)
        throw failed(
          "INPUT_CONFLICT",
          "The project identity changed during remote migrate.",
        );
      checkBindingBytes(deps.root, sourceSnapshot.bytes);
    };
    for (const line of await keepAddressPrivate(deps, target.origin))
      reportProgress(deps, line);
    const authority = await openAuthorityLock(deps.root);
    let exit: (() => void) | undefined;
    try {
      exit = authority.enter(checkSource);
      const migrated = await migrateCloudToServe({
        device,
        checkout: source,
        source: { ...source, adminToken: sourceAdminToken },
        target: { ...target, adminToken: targetAdminToken },
        fetch: fetcher,
        signal: deps.signal,
        journal: migrationJournal(deps.root),
      });
      const localFailure = (error: unknown): never => {
        throw migrationLocalSwitchFailure(
          error,
          migrated,
          target.origin,
          project,
        );
      };
      const credential = await mintServeDevice(
        { ...target, adminToken: targetAdminToken },
        device,
        session,
        fetcher,
        deps.signal,
      ).catch(localFailure);
      const binding = await store
        .replace(
          {
            ...target,
            localDevice: local,
            ...credential,
          },
          () => moveBinding(deps.root, { schema: 1, ...target }),
          () => authority.enter(checkSource),
          attendedSession(deps),
        )
        .catch(localFailure);
      removeMigrationJournal(deps.root);
      return {
        ...migrated,
        origin: target.origin,
        project: target.project,
        device,
        tokenId: credential.id,
        expiresAt: credential.expiresAt,
        binding,
        transport: resolved.transport,
      };
    } finally {
      exit?.();
      authority.close();
    }
  }

  return { connect, status, disconnect, migrate };
}
