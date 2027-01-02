import * as crypto from "node:crypto";
import type { CloudFetch, CloudHttp } from "../ports/cloud-http.ts";
import { processStartTime } from "../adapters/process/index.ts";
import { type PrivateLocation } from "../adapters/fs/private-location.ts";
import { isValidHostId } from "../contract/scope-binding.ts";
import {
  checkPin,
  isCanonicalSigningKey,
  storedEnrollment,
  type Enrollment,
  type HostPin,
  type PinCheckResult,
  type ProjectPin,
} from "./login-enrollment.ts";
// Cloud credentials and the project's cloud binding.
//
// The credential file maps (origin, project UUID, project name) to the device token the Worker issued.
// It is a private device file: a token is read back only under its exact key, so a repository file
// that names another origin or project can never cause a saved token to be sent there. The binding
// (.forge/cloud.json) holds no secret; it is written only after the credential has read back.
import { randomBytes } from "node:crypto";
import { entryKind, nodeConfigFiles } from "../adapters/fs/index.ts";
import {
  createDeviceFiles,
  type DeviceFileChecks,
} from "../adapters/fs/device-identity.ts";
import {
  isPrivateOriginHost,
  isTrailingDotStoredOrigin,
  validateProject,
  validateStoredOrigin,
} from "../adapters/http/origin.ts";
import { windowsPrivateFiles } from "../adapters/process/windows-acl.ts";
import { privateFileGuard } from "../adapters/store-sqlite/private-files.ts";
import type { PrivateFiles } from "../ports/private-files.ts";
import { ForgeFailure } from "../contract/failure.ts";
import { MAX_FANOUT_PROJECTS } from "../contract/fanout.ts";
import { isLoginSession } from "../contract/login-session.ts";
import { removeConflict } from "../core/config/files.ts";
import type { DeviceFiles } from "../ports/device-files.ts";
import type { ForgeHandleStore } from "../ports/secret-provider.ts";
import type { Unavailable, Warning } from "../generated/types.ts";
import { PROJECT_ID_PATTERN } from "./project-manifest.ts";

export const CREDENTIAL_FILE = "credentials.json";
export const BACKUP_FILE = "credentials.backup.json";
export const PROJECT_CREDENTIAL_FILE = "project-credentials.json";
export const HOST_PIN_FILE = "host-pins.json";
export const BINDING_PATH = ".forge/cloud.json";
export const LOCAL_BINDING_PATH = ".forge/local.json";
export const MAX_BOUND_PROJECTS = 64;
const UNKNOWN_EXPIRY_OLDER_FORGE_READS = "9999-12-31T23:59:59.999Z";

/** A saved credential is found only by all three: the exact origin, project UUID and project name. */
export interface CredentialKey {
  readonly origin: string;
  readonly identity: string;
  readonly project: string;
}
export interface Renewal {
  since: number;
  pending?: string;
  sent?: number;
  retry?: number;
}
export interface CredentialSnapshotEntry {
  readonly key: string;
  readonly token: string;
  readonly resolved?: string;
}
export type CredentialSnapshot = readonly CredentialSnapshotEntry[];
export interface DeviceCredential {
  readonly renewal?: Renewal | undefined;
  readonly id: string;
  readonly token: string;
  readonly device: string;
  readonly expiresAt?: string;
  readonly session?: string;
}
export interface IssuedCredential extends DeviceCredential {
  readonly expiresAt: string;
}
export interface ProjectGrant extends IssuedCredential {
  readonly project: string;
}
interface ProjectEntry extends ProjectGrant {
  readonly origin: string;
}
export interface CredentialEntry extends CredentialKey, DeviceCredential {
  readonly enrollment?: Enrollment;
  /** The device id this machine holds locally; `device` is the id sent to the Worker. */
  readonly localDevice: string;
}
export interface CloudBinding {
  readonly schema: 1;
  readonly identity: string;
  readonly origin: string;
  readonly project: string;
}
type BindingPath = typeof BINDING_PATH | typeof LOCAL_BINDING_PATH;
export interface BindingSnapshot {
  readonly path: BindingPath;
  readonly binding: CloudBinding;
  readonly bytes: Uint8Array;
}
type Guard = () => import("../ports/store.ts").StoreGuardExit;
type BindingWrite = () => "created" | "unchanged";
type OriginTest = (origin: string) => boolean;
export interface CredentialStore {
  hostPin?(key: {
    readonly origin: string;
    readonly project: string;
  }): HostPin | undefined;
  readonly handles?: ForgeHandleStore | Unavailable;
  renew?(
    key: CredentialKey,
    now: number,
  ): Promise<DeviceCredential | undefined>;
  lookup(key: CredentialKey, nowMs: number): DeviceCredential | undefined;
  snapshot?(
    key: CredentialKey,
    device: string,
    id: string,
  ): Promise<CredentialSnapshot>;
  renewalMayRecover?(
    key: CredentialKey,
    id: string,
    http: Pick<CloudHttp, "origin" | "project" | "capabilities">,
    signal: AbortSignal,
  ): Promise<boolean>;
  pending?(key: CredentialKey): string | undefined;
  associations(identity: string): readonly CredentialKey[];
  boundForOrigin(origin: string): readonly CredentialKey[];
  lookupProject(
    key: { readonly origin: string; readonly project: string },
    nowMs: number,
  ): DeviceCredential | undefined;
  saveProjects(
    origin: string,
    grants: readonly ProjectGrant[],
    merge?: boolean,
  ): Promise<void>;
  save(entry: CredentialEntry): Promise<void>;
  save(
    entry: CredentialEntry,
    bind: BindingWrite,
    guard?: Guard,
    ownEarlier?: OriginTest,
    acceptHostChange?: string,
    replacing?: boolean,
    onPinCheck?: (result: PinCheckResult) => void,
    attended?: boolean,
    expected?: CredentialSnapshot,
    boundHere?: boolean,
  ): Promise<ReturnType<BindingWrite>>;
  replace(
    entry: CredentialEntry,
    bind: BindingWrite,
    guard?: Guard,
    attended?: boolean,
  ): Promise<ReturnType<BindingWrite>>;
  remove(
    key: CredentialKey,
    removal: CredentialRemoval,
  ): Promise<string | undefined>;
  removeByIdentity(
    identity: string,
    usedElsewhere?: OriginTest,
    checkActive?: () => void,
  ): Promise<string | undefined>;
}

export function isEphemeralTunnelOrigin(origin: string): boolean {
  try {
    const hostname = new URL(origin).hostname;
    return (
      hostname === "127.0.0.1" ||
      hostname === "localhost" ||
      hostname === "[::1]" ||
      hostname.endsWith(".trycloudflare.com")
    );
  } catch {
    return false;
  }
}
export const isDeviceOrigin = (origin: string): boolean =>
  isEphemeralTunnelOrigin(origin) ||
  (URL.canParse(origin) && isPrivateOriginHost(new URL(origin).hostname));
type Target = Omit<CredentialKey, "identity">;
const isSiblingTunnel = (one: Target, other: Target): boolean =>
  one.project === other.project &&
  isEphemeralTunnelOrigin(one.origin) &&
  isEphemeralTunnelOrigin(other.origin);

interface CredentialRemoval {
  readonly checkActive: () => void;
  readonly checkBinding: (tokenId: string | undefined) => void;
  readonly removeBinding: (tokenId: string | undefined) => void;
  readonly usedElsewhere?: () => boolean;
  readonly everyLogin?: boolean;
}
export interface CredentialStoreOptions {
  /** Pauses between attempts to take the file lock. */
  readonly wait?: (ms: number) => Promise<void>;
  readonly attempts?: number;
  readonly renewal?: {
    mayWrite?: boolean;
    root: string;
    fetch?: CloudFetch;
    key?: () => crypto.KeyObject;
    warn?: (message: string) => void;
  };
  readonly handles?: ForgeHandleStore | Unavailable;
}

const DAY_MS = 86_400_000;
const FILE_LIMIT = 1_048_576;
const BINDING_LIMIT = 4_096;
const WIRE_DEVICE = /^[A-Za-z0-9][\w.:-]{0,127}$/;
const LOCAL_DEVICE = /^[^\s/\\]{1,256}$/;
const TOKEN_ID = /^[0-9a-f]{16}$/;
const TOKEN = /^fct_([0-9a-f]{16})\.[A-Za-z0-9_-]{43}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const FORMAT = "forge/device-credential/1";
const HANDLE_HEAD = "forge-handle/1/";
const TOKEN_REFERENCE =
  /^forge-handle\/1\/cloud-token\/([0-9a-f]{16})(?:\/([a-z0-9][a-z0-9.-]{0,127}))?$/;

export function cloudTokenHandle(id: string, nonce?: string): string {
  return nonce === undefined
    ? `cloud-token/${id}`
    : `cloud-token/${id}/${nonce}`;
}

export function cloudTokenReference(id: string, nonce?: string): string {
  return `${HANDLE_HEAD}${cloudTokenHandle(id, nonce)}`;
}

export function credentialTokenHandle(
  token: string,
  id: string,
): string | undefined {
  const match = TOKEN_REFERENCE.exec(token);
  return match?.[1] === id ? token.slice(HANDLE_HEAD.length) : undefined;
}

const unavailableOf = (value: unknown): value is Unavailable =>
  typeof value === "object" &&
  value !== null &&
  (value as { readonly kind?: unknown }).kind === "unavailable";

export function inlineCloudToken(token: string, id: string): boolean {
  return TOKEN.exec(token)?.[1] === id;
}

const storedCloudToken = (token: string, id: string): boolean =>
  inlineCloudToken(token, id) || credentialTokenHandle(token, id) !== undefined;

const integrity = (): ForgeFailure =>
  new ForgeFailure({
    code: "ACCOUNT_INTEGRITY",
    message:
      "The cloud credential file failed integrity checks and was left as it is",
    retry: "never",
    repair:
      "Check ~/.forge/cloud/credentials.json is yours and private, or remove it and log in again.",
  });
const unusable = (): ForgeFailure =>
  new ForgeFailure({
    code: "UNAVAILABLE",
    message: "The Forge cloud returned a credential that failed its checks",
    retry: "never",
  });
const MOVE_BINDING =
  "Login never changes an established cloud binding. To move it, run forge auth logout, then forge auth login --origin <https-origin> --project <project>. Shared work stays on the old server. Logout removes every saved login of this project on this device. Other projects keep theirs, local work stays, and the old token is not revoked.";
const conflict = (message: string, repair = MOVE_BINDING): ForgeFailure =>
  new ForgeFailure({ code: "INPUT_CONFLICT", message, retry: "never", repair });
const invalidInput = (message: string): ForgeFailure =>
  new ForgeFailure({ code: "INPUT_INVALID", message, retry: "never" });

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const exactly = (value: Record<string, unknown>, names: readonly string[]) =>
  Object.keys(value).length === names.length &&
  names.every((name) => Object.hasOwn(value, name));
/** Milliseconds of an ISO string that round-trips exactly, or undefined. */
function isoMs(value: unknown): number | undefined {
  if (typeof value !== "string" || !ISO.test(value)) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value
    ? ms
    : undefined;
}
const keyOf = (key: CredentialKey): string =>
  `${key.origin}|${key.identity}|${key.project}`;

export function offlineViews(
  files: DeviceFiles,
  warnings?: Warning[],
): boolean {
  try {
    const settings: unknown = JSON.parse(
      files.read("settings.json")?.replace(/^\uFEFF/, "") ?? "{}",
    );
    return (
      !!settings &&
      typeof settings === "object" &&
      "offlineEdits" in settings &&
      settings.offlineEdits === "on"
    );
  } catch (error) {
    if (error instanceof ForgeFailure)
      warnings?.push({
        code: "UNAVAILABLE",
        message: "Offline saving is off. " + error.error.message,
      });
    return false;
  }
}

/** The home's cloud folder as private device files, with the host's native checks on Windows. */
export function openCloudFiles(
  home: PrivateLocation | undefined,
  security?: DeviceFileChecks,
  /** Inspection only: the folder is verified, never rewritten. `native` stands in for the Windows calls. */
  inspect?: { readonly native?: (() => PrivateFiles) | undefined },
  repairSettings = false,
): DeviceFiles {
  if (home === undefined || home === "")
    throw new ForgeFailure({
      code: "UNAVAILABLE",
      message: "Cloud credentials need a home directory",
      retry: "never",
    });
  let guard: ReturnType<typeof privateFileGuard> | undefined;
  const native = inspect?.native ?? windowsPrivateFiles;
  const options = {
    requireOwner: true,
    ...(inspect === undefined ? {} : { protectDirectories: false }),
  };
  const host: DeviceFileChecks | undefined =
    security ??
    (process.platform === "win32" || inspect?.native !== undefined
      ? {
          parent(path, childExists) {
            guard ??= privateFileGuard(native(), options);
            return guard.parent(path, childExists);
          },
          directory(path, created) {
            guard ??= privateFileGuard(native(), options);
            guard.directory(path, created);
          },
          file(path) {
            guard ??= privateFileGuard(native(), options);
            guard.file(path);
          },
        }
      : undefined);
  function owned(path: string) {
    if (security) return security.file(path);
    if (!host) return;
    try {
      return host.file(path);
    } catch {
      const acl = native();
      if (acl.owner(path) !== acl.sid) throw integrity();
    }
  }
  const repair = repairSettings ? owned : undefined;
  return createDeviceFiles(home, host, "cloud", processStartTime, repair);
}

/** Parse and check the Worker's credential string; the token is never quoted in a failure. */
export function parseDeviceCredential(
  text: string,
  wireDevice: string,
  nowMs: number,
  session?: string,
): IssuedCredential {
  let value: Record<string, unknown> | undefined;
  try {
    value = record(JSON.parse(text));
  } catch {
    throw unusable();
  }
  if (
    value === undefined ||
    !exactly(value, [
      "format",
      "id",
      "token",
      "device",
      "expiresAt",
      ...(session === undefined ? [] : ["session"]),
    ]) ||
    value.format !== FORMAT ||
    typeof value.id !== "string" ||
    !TOKEN_ID.test(value.id) ||
    typeof value.token !== "string" ||
    TOKEN.exec(value.token)?.[1] !== value.id ||
    value.device !== wireDevice ||
    value.session !== session
  )
    throw unusable();
  const expires = isoMs(value.expiresAt);
  if (
    expires === undefined ||
    expires <= nowMs ||
    expires > nowMs + 91 * DAY_MS
  )
    throw unusable();
  return {
    id: value.id,
    token: value.token,
    device: wireDevice,
    expiresAt: value.expiresAt as string,
    ...(session === undefined ? {} : { session }),
  };
}

function isProjectName(name: unknown): name is string {
  try {
    return typeof name === "string" && validateProject(name) === name;
  } catch {
    return false;
  }
}

export function parseFanoutCredential(
  text: string,
  wireDevice: string,
  nowMs: number,
  own: string,
  session?: string,
): {
  credential: IssuedCredential;
  grants: readonly ProjectGrant[];
  skipped: readonly string[];
} {
  let value: Record<string, unknown> | undefined;
  try {
    value = record(JSON.parse(text));
  } catch {
    throw unusable();
  }
  const { projects = [], skipped = [], ...rest } = value ?? {};
  if (
    !Array.isArray(projects) ||
    projects.length > MAX_FANOUT_PROJECTS ||
    !Array.isArray(skipped) ||
    skipped.length > MAX_FANOUT_PROJECTS ||
    !skipped.every(isProjectName)
  )
    throw unusable();
  const credential = parseDeviceCredential(
    JSON.stringify(rest),
    wireDevice,
    nowMs,
    session,
  );
  const seen = new Set([own]);
  const grants = projects.map((item: unknown): ProjectGrant => {
    const fields = record(item);
    if (
      fields === undefined ||
      !exactly(fields, ["project", "id", "token", "expiresAt"]) ||
      typeof fields.project !== "string" ||
      seen.has(fields.project)
    )
      throw unusable();
    try {
      if (validateProject(fields.project) !== fields.project) throw unusable();
    } catch {
      throw unusable();
    }
    seen.add(fields.project);
    const { project, id, token, expiresAt } = fields;
    return {
      ...parseDeviceCredential(
        JSON.stringify({
          format: FORMAT,
          id,
          token,
          device: wireDevice,
          expiresAt,
          ...(session === undefined ? {} : { session }),
        }),
        wireDevice,
        nowMs,
        session,
      ),
      project,
    };
  });
  return { credential, grants, skipped };
}

const KEPT_HOST_KEY =
  "The new host key was kept; run forge auth login again to finish the login.";
function withKeptHostKey(error: unknown): ForgeFailure {
  if (error instanceof ForgeFailure) {
    const base = error.error.message.replace(/\.$/, "");
    return new ForgeFailure(
      { ...error.error, message: `${base}. ${KEPT_HOST_KEY}` },
      error.reasonId,
    );
  }
  return new ForgeFailure({
    code: "UNAVAILABLE",
    message: `The cloud credential could not be saved. ${KEPT_HOST_KEY}`,
    retry: "never",
  });
}

function validEntryOrigin(origin: string, allowTrailingDot: boolean): boolean {
  try {
    return validateStoredOrigin(origin) === origin;
  } catch {
    return allowTrailingDot && isTrailingDotStoredOrigin(origin);
  }
}

const isAside = (entry: { readonly origin: string }): boolean =>
  isTrailingDotStoredOrigin(entry.origin);
const splitAside = <T extends { readonly origin: string }>(
  map: Readonly<Record<string, T>>,
): {
  readonly entries: Record<string, T>;
  readonly aside: Record<string, T>;
} => {
  const entries: Record<string, T> = {};
  const aside: Record<string, T> = {};
  for (const [key, item] of Object.entries(map))
    if (isAside(item)) aside[key] = item;
    else entries[key] = item;
  return { entries, aside };
};

const projectKey = (origin: string, project: string): string =>
  `${origin}|${project}`;

function parseProjectEntry(
  key: string,
  value: unknown,
  allowTrailingDot = false,
): ProjectEntry {
  const fields = record(value);
  if (
    fields === undefined ||
    !exactly(fields, [
      "origin",
      "project",
      "device",
      "id",
      "token",
      "expiresAt",
      ...(Object.hasOwn(fields, "session") ? ["session"] : []),
    ])
  )
    throw integrity();
  const { origin, project, device, id, token, expiresAt, session } = fields;
  try {
    if (
      typeof origin !== "string" ||
      typeof project !== "string" ||
      !validEntryOrigin(origin, allowTrailingDot) ||
      validateProject(project) !== project ||
      typeof device !== "string" ||
      !WIRE_DEVICE.test(device) ||
      typeof id !== "string" ||
      !TOKEN_ID.test(id) ||
      typeof token !== "string" ||
      !storedCloudToken(token, id) ||
      typeof expiresAt !== "string" ||
      isoMs(expiresAt) === undefined ||
      (session !== undefined && !isLoginSession(session)) ||
      projectKey(origin, project) !== key
    )
      throw integrity();
    return {
      origin,
      project,
      device,
      id,
      token,
      expiresAt,
      ...(session === undefined ? {} : { session }),
    };
  } catch {
    throw integrity();
  }
}

function parseProjectFile(text: string): Record<string, ProjectEntry> {
  let value: Record<string, unknown> | undefined;
  try {
    value = record(JSON.parse(text));
  } catch {
    throw integrity();
  }
  const entries = record(value?.entries);
  if (
    value === undefined ||
    !exactly(value, ["schema", "entries"]) ||
    value.schema !== 1 ||
    entries === undefined
  )
    throw integrity();
  return Object.fromEntries(
    Object.entries(entries).map(([key, entry]) => [
      key,
      parseProjectEntry(key, entry, true),
    ]),
  );
}

/** One stored entry, or an integrity failure; its key must be the one it is stored under. */
function parseEntry(
  key: string,
  value: unknown,
  allowTrailingDot = false,
): CredentialEntry {
  const fields = record(value);
  if (
    fields === undefined ||
    !exactly(fields, [
      "origin",
      "identity",
      "project",
      "localDevice",
      ...(Object.hasOwn(fields, "enrollment") ? ["enrollment"] : []),
      "device",
      "id",
      "token",
      "expiresAt",
      ...(Object.hasOwn(fields, "session") ? ["session"] : []),
    ])
  )
    throw integrity();
  const {
    origin,
    identity,
    project,
    localDevice,
    device,
    id,
    token,
    expiresAt,
    session,
  } = fields;
  try {
    if (
      typeof origin !== "string" ||
      typeof project !== "string" ||
      !validEntryOrigin(origin, allowTrailingDot) ||
      validateProject(project) !== project ||
      typeof identity !== "string" ||
      !PROJECT_ID_PATTERN.test(identity) ||
      typeof localDevice !== "string" ||
      !LOCAL_DEVICE.test(localDevice) ||
      typeof device !== "string" ||
      !WIRE_DEVICE.test(device) ||
      typeof id !== "string" ||
      !TOKEN_ID.test(id) ||
      typeof token !== "string" ||
      !storedCloudToken(token, id) ||
      typeof expiresAt !== "string" ||
      isoMs(expiresAt) === undefined ||
      (session !== undefined && !isLoginSession(session)) ||
      keyOf({ origin, identity, project }) !== key
    )
      throw integrity();
    const enrollment =
      fields.enrollment === undefined
        ? undefined
        : storedEnrollment(fields.enrollment, () => {
            throw integrity();
          });
    return {
      ...(enrollment === undefined ? {} : { enrollment }),
      origin,
      identity,
      project,
      localDevice,
      device,
      id,
      token,
      ...(expiresAt === UNKNOWN_EXPIRY_OLDER_FORGE_READS ? {} : { expiresAt }),
      ...(session === undefined ? {} : { session }),
    };
  } catch {
    throw integrity();
  }
}

interface HostPinFile {
  readonly schema: 1;
  readonly hosts: Record<string, string>;
  readonly projects: Record<string, ProjectPin>;
}

const pinIntegrity = (): ForgeFailure =>
  new ForgeFailure({
    code: "ACCOUNT_INTEGRITY",
    message: "The host signing key pin file failed integrity checks",
    retry: "never",
    repair: "Check ~/.forge/cloud/host-pins.json is yours and private.",
  });

function parseHostPinFile(text: string): HostPinFile {
  try {
    const value = record(JSON.parse(text));
    const hosts = record(value?.hosts);
    const projects = record(value?.projects);
    if (
      !value ||
      !exactly(value, ["schema", "hosts", "projects"]) ||
      value.schema !== 1 ||
      !hosts ||
      !projects
    )
      throw pinIntegrity();
    const parsedHosts: Record<string, string> = {};
    for (const [origin, key] of Object.entries(hosts)) {
      if (
        !origin.startsWith("https://") ||
        validateStoredOrigin(origin) !== origin ||
        !isCanonicalSigningKey(key)
      )
        throw pinIntegrity();
      parsedHosts[origin] = key;
    }
    const parsedProjects: Record<string, ProjectPin> = {};
    for (const [key, entry] of Object.entries(projects)) {
      const [origin, project, extra] = key.split("|");
      const f = record(entry);
      if (
        extra !== undefined ||
        !origin ||
        !project ||
        validateStoredOrigin(origin) !== origin ||
        validateProject(project) !== project ||
        !Object.hasOwn(parsedHosts, origin) ||
        !f ||
        !exactly(f, ["projectId", "zoneId", "assignmentGeneration"]) ||
        !isValidHostId(f.projectId) ||
        !isValidHostId(f.zoneId) ||
        typeof f.assignmentGeneration !== "number" ||
        !Number.isSafeInteger(f.assignmentGeneration) ||
        f.assignmentGeneration < 1
      )
        throw pinIntegrity();
      parsedProjects[key] = {
        projectId: f.projectId,
        zoneId: f.zoneId,
        assignmentGeneration: f.assignmentGeneration,
      };
    }
    return { schema: 1, hosts: parsedHosts, projects: parsedProjects };
  } catch {
    throw pinIntegrity();
  }
}

function serializeHostPins(pins: HostPinFile): string {
  const hosts = Object.fromEntries(Object.entries(pins.hosts).sort());
  const projects = Object.fromEntries(Object.entries(pins.projects).sort());
  return `${JSON.stringify({ schema: 1, hosts, projects }, null, 2)}\n`;
}

function pinFor(
  pins: HostPinFile,
  key: { readonly origin: string; readonly project: string },
): HostPin | undefined {
  const pk = projectKey(key.origin, key.project);
  const signingPublicKey = Object.hasOwn(pins.hosts, key.origin)
    ? pins.hosts[key.origin]
    : undefined;
  const project = Object.hasOwn(pins.projects, pk)
    ? pins.projects[pk]
    : undefined;
  return signingPublicKey || project
    ? {
        ...(signingPublicKey ? { signingPublicKey } : {}),
        ...(project ? { project } : {}),
      }
    : undefined;
}

function parseFile(text: string): Record<string, CredentialEntry> {
  let value: Record<string, unknown> | undefined;
  try {
    value = record(JSON.parse(text));
  } catch {
    throw integrity();
  }
  const entries = record(value?.entries);
  if (
    value === undefined ||
    !exactly(value, ["schema", "entries"]) ||
    value.schema !== 1 ||
    entries === undefined
  )
    throw integrity();
  const map: Record<string, CredentialEntry> = {};
  for (const [key, entry] of Object.entries(entries))
    map[key] = parseEntry(key, entry, true);
  return map;
}
const asStored = <T extends DeviceCredential>(entry: T): T => ({
  ...entry,
  expiresAt: entry.expiresAt ?? UNKNOWN_EXPIRY_OLDER_FORGE_READS,
});
function serialize<T extends DeviceCredential>(
  map: Readonly<Record<string, T>>,
  aside: Readonly<Record<string, T>> = {},
): string {
  const combined = { ...aside, ...map };
  const entries: Record<string, T> = {};
  for (const key of Object.keys(combined).sort())
    entries[key] = asStored(combined[key]!);
  return `${JSON.stringify({ schema: 1, entries }, null, 2)}\n`;
}

export function credentialStore(
  files: DeviceFiles,
  options: CredentialStoreOptions = {},
): CredentialStore {
  const attempts = options.attempts ?? 20;
  const wait =
    options.wait ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const loadAll = (): Record<string, CredentialEntry> => {
    const text = files.read(CREDENTIAL_FILE);
    return text === undefined ? {} : parseFile(text);
  };
  const load = (): Record<string, CredentialEntry> =>
    splitAside(loadAll()).entries;
  type States = Record<string, Renewal & { id: string }>;
  type Entries = Record<string, CredentialEntry>;
  const side = "renewals.json",
    warn = options.renewal?.warn ?? console.warn;
  let warned = false;
  type Transition = {
    name: string;
    fingerprint: string;
    state: States[string] | null;
  };
  const fingerprint = (e: CredentialEntry) =>
    crypto.hash(
      "sha256",
      JSON.stringify([
        e.id,
        e.device,
        e.token,
        e.expiresAt ?? UNKNOWN_EXPIRY_OLDER_FORGE_READS,
      ]),
    );
  function reportInvalid(message = "Skipped an invalid device renewal entry.") {
    if (!warned) warn(message);
    warned = true;
  }
  function renewals(
    all: Entries,
    strict = false,
    heal = false,
    warnOnRepair = false,
    applied?: (name: string) => void,
  ): States {
    const valid: States = {};
    let read = false;
    try {
      const text = files.read(side);
      read = true;
      if (text === undefined) return valid;
      if (!text || Buffer.byteLength(text) > 65536) throw integrity();
      const file = JSON.parse(text) as {
        schema: number;
        entries: States;
        transition?: Transition;
      };
      if (file.schema !== 1 || !record(file.entries)) throw integrity();
      const change = file.transition;
      if (
        change &&
        typeof change.name === "string" &&
        Object.hasOwn(all, change.name) &&
        fingerprint(all[change.name]!) === change.fingerprint
      ) {
        applied?.(change.name);
        if (change.state === null) delete file.entries[change.name];
        else file.entries[change.name] = change.state;
      }
      for (const [name, r] of Object.entries(file.entries)) {
        const e = all[name];
        if (!e || e.enrollment) continue;
        if (!record(r) || typeof r.id !== "string") {
          reportInvalid();
          continue;
        }
        if (e.id !== r.id) continue;
        if (
          !Number.isSafeInteger(r.since) ||
          (r.retry !== undefined && !Number.isSafeInteger(r.retry)) ||
          (r.pending !== undefined &&
            (typeof r.pending !== "string" ||
              !storedCloudToken(r.pending, e.id) ||
              !Number.isSafeInteger(r.sent)))
        ) {
          reportInvalid();
          continue;
        }
        valid[name] = r.pending === e.token ? { id: e.id, since: r.sent! } : r;
      }
      return valid;
    } catch {
      if (heal && read) {
        if (warnOnRepair)
          reportInvalid("Discarded damaged device renewal state.");
        return valid;
      }
      if (strict && !read)
        throw new ForgeFailure({
          code: "ACCOUNT_INTEGRITY",
          message: "Could not read renewals.json.",
          retry: "never",
          repair:
            "Restore read access to ~/.forge/cloud/renewals.json and retry.",
        });
      if (strict) throw integrity();
      reportInvalid(
        "Device renewal state unavailable. Reconnect with a keyed mint.",
      );
      return {};
    }
  }
  const matching = (
    all: Entries,
    target: Pick<CredentialEntry, "identity" | "project" | "device" | "id">,
  ) =>
    Object.entries(all).filter(
      ([, other]) =>
        other.identity === target.identity &&
        other.project === target.project &&
        other.device === target.device &&
        other.id === target.id,
    );
  const renewalOf = (all: Entries, name: string) => {
    const e = all[name];
    if (!e) return;
    const states = renewals(all),
      r = states[name],
      peer = Object.keys(all)
        .filter((k) => all[k]!.id === e.id && all[k]!.project === e.project)
        .map((k) => states[k])
        .find((s) => s?.pending);
    return r?.pending ? r : peer ? (r ? { ...peer, since: r.since } : peer) : r;
  };
  function writeRenewal(
    all: Entries,
    name: string,
    r?: Renewal,
    peers: string[] = [name],
    pending?: Record<string, string>,
    heal = false,
  ) {
    if (!r && files.read(side) === undefined) return;
    const entries = renewals(all, true, heal);
    if (r)
      for (const key of peers)
        entries[key] = {
          ...r,
          id: all[key]!.id,
          ...(pending && { pending: pending[key]! }),
        };
    else delete entries[name];
    writeStates(entries);
  }
  function writeStates(entries: States, transition?: Transition) {
    const text = JSON.stringify({ schema: 1, entries, transition });
    if (Buffer.byteLength(text) > 65536) {
      if (transition) {
        warn("Could not save device renewal state.");
        return;
      }
      throw integrity();
    }
    files.write(side, text);
    if (files.read(side) !== text) throw integrity();
  }
  const handleStore: ForgeHandleStore | undefined =
    options.handles === undefined || unavailableOf(options.handles)
      ? undefined
      : options.handles;

  async function referenced<T extends DeviceCredential>(
    map: Readonly<Record<string, T>>,
    staged?: string[],
  ): Promise<Record<string, T> | undefined> {
    if (handleStore === undefined) return undefined;
    const next: Record<string, T> = {};
    for (const [key, entry] of Object.entries(map)) {
      if (
        credentialTokenHandle(entry.token, entry.id) !== undefined ||
        !inlineCloudToken(entry.token, entry.id)
      ) {
        next[key] = entry;
        continue;
      }
      const nonce = randomBytes(8).toString("hex");
      const name = cloudTokenHandle(entry.id, nonce);
      const enrollment = (
        entry as DeviceCredential & { enrollment?: Enrollment }
      ).enrollment;
      const secret = enrollment?.privateKey
        ? JSON.stringify([entry.token, enrollment.privateKey])
        : entry.token;
      staged?.push(name);
      const put = await handleStore.set(name, secret);
      if (unavailableOf(put)) return undefined;
      const back = await handleStore.get(name);
      if (unavailableOf(back)) return undefined;
      if (back !== secret) throw integrity();
      const copy = { ...entry };
      if (enrollment) {
        const publicData = { ...enrollment };
        delete publicData.privateKey;
        Object.assign(copy, { enrollment: publicData });
      }
      next[key] = { ...copy, token: cloudTokenReference(entry.id, nonce) };
    }
    return next;
  }

  function refHandles<T extends DeviceCredential>(
    map: Readonly<Record<string, T>>,
  ): Set<string> {
    const out = new Set<string>();
    for (const entry of Object.values(map)) {
      const handle = credentialTokenHandle(entry.token, entry.id);
      if (handle !== undefined) out.add(handle);
    }
    return out;
  }

  async function prepareMigration(
    credentials: Record<string, CredentialEntry>,
    projects: Record<string, ProjectEntry>,
    previousCredentials: Readonly<Record<string, CredentialEntry>>,
    previousProjects: Readonly<Record<string, ProjectEntry>>,
    staged?: string[],
  ): Promise<
    | {
        readonly credentials: Record<string, CredentialEntry>;
        readonly projects: Record<string, ProjectEntry>;
        readonly superseded: readonly string[];
      }
    | undefined
  > {
    const nextCredentials = await referenced(credentials, staged);
    if (nextCredentials === undefined) return undefined;
    const nextProjects = await referenced(projects, staged);
    if (nextProjects === undefined) return undefined;
    if (
      Object.entries(previousCredentials).some(
        ([name, entry]) =>
          nextCredentials[name] &&
          entry.token !== nextCredentials[name].token &&
          inlineCloudToken(entry.token, entry.id),
      )
    ) {
      let applied: string | undefined;
      const states = renewals(loadAll(), true, true, false, (name) => {
        applied = name;
      });
      if (
        applied &&
        previousCredentials[applied]?.token !== nextCredentials[applied]?.token
      )
        writeStates(states);
    }
    const keep = new Set([
      ...refHandles(nextCredentials),
      ...refHandles(nextProjects),
    ]);
    const superseded = [
      ...new Set([
        ...refHandles(previousCredentials),
        ...refHandles(previousProjects),
      ]),
    ].filter((handle) => !keep.has(handle));
    return {
      credentials: nextCredentials,
      projects: nextProjects,
      superseded,
    };
  }

  function dropPlaintextBackup(removed: readonly string[]): void {
    const text = files.read(BACKUP_FILE);
    if (text === undefined) return;
    const kept = Object.entries(parseFile(text));
    const current = loadAll();
    const onlyCopy = kept.some(
      ([name]) => !Object.hasOwn(current, name) && !removed.includes(name),
    );
    const plain = kept.some(([, entry]) =>
      inlineCloudToken(entry.token, entry.id),
    );
    if (plain && !onlyCopy) files.remove(BACKUP_FILE);
  }

  function waitingHandles(states: States, names: readonly string[]) {
    return names.flatMap((name) => {
      const state = states[name];
      return state?.pending
        ? (credentialTokenHandle(state.pending, state.id) ?? [])
        : [];
    });
  }
  async function bestEffortCleanup(
    names: readonly string[],
    removed: readonly string[] = [],
  ): Promise<void> {
    try {
      if (removed.length && files.read(side) !== undefined)
        writeRenewal(loadAll(), removed[0]!);
    } catch {
      warn("Could not clear device renewal state.");
    }
    if (handleStore === undefined) return;
    try {
      dropPlaintextBackup(removed);
    } catch {
      warn("Could not remove plaintext credential backup.");
    }
    await dropStaged(names);
  }

  async function dropStaged(
    names: readonly string[],
    fresh = false,
    checkProjects = true,
  ): Promise<void> {
    if (handleStore === undefined || !names.length) return;
    let used: Set<string>;
    try {
      const all = loadAll();
      const projectsText = checkProjects
        ? files.read(PROJECT_CREDENTIAL_FILE)
        : undefined;
      const projects =
        projectsText === undefined ? {} : parseProjectFile(projectsText);
      used = new Set([...refHandles(all), ...refHandles(projects)]);
      let states: States;
      try {
        states = renewals(all, true);
      } catch {
        const owners = new Set(Object.values(all).map((entry) => entry.id));
        for (const name of names) {
          const id = TOKEN_REFERENCE.exec(HANDLE_HEAD + name)?.[1];
          if (!fresh && (!id || owners.has(id))) used.add(name);
        }
        states = {};
      }
      for (const [name, state] of Object.entries(states)) {
        const handle =
          state.pending === undefined
            ? undefined
            : credentialTokenHandle(state.pending, all[name]!.id);
        if (handle !== undefined) used.add(handle);
      }
    } catch {
      return;
    }
    for (const name of new Set(names)) {
      if (used.has(name)) continue;
      try {
        await handleStore.delete(name);
      } catch {
        continue;
      }
    }
  }

  /** Never held while waiting for approval: taken only to merge one verified entry. */
  async function lock(checkActive?: () => void): Promise<{ release(): void }> {
    for (let attempt = 1; ; attempt++) {
      checkActive?.();
      try {
        return files.lock();
      } catch (error) {
        if (
          !(error instanceof ForgeFailure) ||
          error.error.code !== "INPUT_CONFLICT" ||
          attempt >= attempts
        )
          throw error;
        await wait(100);
      }
    }
  }

  return {
    ...(options.handles === undefined ? {} : { handles: options.handles }),
    hostPin(key) {
      const text = files.read(HOST_PIN_FILE);
      return text === undefined
        ? undefined
        : pinFor(parseHostPinFile(text), key);
    },
    async renew(key, now) {
      const opts = options.renewal,
        name = keyOf(key);
      if (!opts) return;
      const due = (all: Entries) => {
        const e = all[name],
          r = renewalOf(all, name);
        if (!e || !r) return;
        if (r.pending) return r;
        if (!e.expiresAt) return;
        const end = Date.parse(e.expiresAt);
        if (
          (r.retry === undefined ||
            now >= r.retry ||
            r.retry - now > 86400000) &&
          now * 2 >= end + r.since &&
          now < end
        )
          return r;
      };
      if (!due(load())) return;
      if (!opts.mayWrite)
        return void warn(
          "Device access expires soon. Run a writing command such as forge issue create to renew it.",
        );
      let held, accepted: DeviceCredential | undefined;
      try {
        held = files.lock();
      } catch {
        return;
      }
      const failure =
        "Could not renew device access. Check the clock. Release claims first, mint a new keyed token and reconnect with forge remote connect.";
      try {
        const all = loadAll(),
          r = due(all);
        if (!r) return;
        const entry = all[name]!,
          { origin, project, id, device } = entry;
        validateStoredOrigin(origin);
        const { resolveStoredCredential } =
          await import("./cloud-credential.ts");
        const handles = options.handles;
        const peers = Object.keys(all).filter(
          (k) => all[k]!.id === id && all[k]!.project === project,
        );
        const save = (state: Renewal, pending?: Record<string, string>) =>
          writeRenewal(all, name, state, peers, pending);
        const refsOf = (pick: (k: string) => string) =>
          peers.flatMap((k) => credentialTokenHandle(pick(k), id) ?? []);
        const digest = (t: string) => crypto.hash("sha256", t.split(".")[1]!);
        const week = 604800000;
        const signal = AbortSignal.timeout(5000);
        let made: string[] = [],
          replaced: string[] = [];
        const stage = async () => {
          const existing = renewals(all, true),
            refs: Record<string, string> = {};
          try {
            for (const k of peers) {
              const kept = existing[k]?.pending,
                handle = credentialTokenHandle(all[k]!.token, id),
                kh = kept && credentialTokenHandle(kept, id),
                raw = kh
                  ? await handleStore?.get(kh).catch(() => undefined)
                  : kept;
              if (kept && Boolean(kh) === Boolean(handle) && raw === token) {
                refs[k] = kept;
                continue;
              }
              if (kh) replaced.push(kh);
              const next = await referenced({ [k]: { ...all[k]!, token } });
              if (!next && handle) throw integrity();
              const added = credentialTokenHandle(
                (refs[k] = next?.[k]?.token ?? token),
                id,
              );
              if (added) made.push(added);
            }
          } catch (error) {
            await dropStaged(made);
            throw error;
          }
          const keptRefs = new Set(refsOf((k) => refs[k]!));
          replaced = replaced.filter((h) => !keptRefs.has(h));
          return refs;
        };
        const promote = async (
          refs: Record<string, string>,
          since: number,
          expiry: number,
        ) => {
          const expiresAt = new Date(expiry).toISOString();
          accepted = { id, device, token, expiresAt };
          const old = refsOf((k) => all[k]!.token);
          try {
            for (const k of peers)
              all[k] = { ...all[k]!, token: refs[k]!, expiresAt };
            persist(files.read(CREDENTIAL_FILE), all);
          } catch (error) {
            await dropStaged(made);
            throw error;
          }
          save({ since });
          await dropStaged([...old, ...replaced]);
          return accepted;
        };
        let token = `fct_${id}.${randomBytes(32).toString("base64url")}`;
        if (r.pending) {
          const staged = { ...entry, token: r.pending };
          const candidate = await resolveStoredCredential(staged, handles);
          token = candidate.token;
          const { proveToken } = await import("./remote-connect.ts");
          try {
            const deps = { ...opts, signal, now: () => now };
            await proveToken(deps, entry, candidate);
            return await promote(await stage(), r.sent!, r.sent! + week);
          } catch (error) {
            if (!(
              error instanceof ForgeFailure &&
              error.error.code === "AUTH_INVALID"
            ))
              throw error;
          }
        }
        const old = await resolveStoredCredential(entry, handles);
        const expiry =
          entry.expiresAt ?? peers.map((k) => all[k]!.expiresAt).find(Boolean);
        if (expiry && now >= Date.parse(expiry)) return;
        const newHash = digest(token);
        const { meshIdentity } = await import("./mesh-identity.ts");
        const key = opts.key?.() ?? meshIdentity(opts.root).read()?.privateKey;
        if (!key) throw Error();
        const domain = "forge/serve/token-renew/v1";
        const proof = [domain, project, id, digest(old.token), newHash, now];
        const bytes = Buffer.from(JSON.stringify(proof));
        const signature = crypto.sign(null, bytes, key).toString("base64url");
        const refs = await stage();
        save({ since: r.since, sent: now }, refs);
        made = [];
        await dropStaged(replaced);
        replaced = [];
        const http = await import("../adapters/http/index.ts");
        const url = origin + "/p/" + project + "/token/renew";
        const authorization = "Bearer " + old.token;
        const response = await (opts.fetch ?? http.defaultCloudFetch)(url, {
          method: "POST",
          redirect: "manual",
          signal,
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify({ newHash, time: now, signature }),
        });
        const { status } = response;
        if (status >= 500 || status === 404) await response.body?.cancel();
        else {
          const text = await http.readBody(response, 4096, signal);
          const body = record(JSON.parse(text));
          const value = record(body?.value),
            end = value?.expiresAt;
          if (
            status === 200 &&
            body?.ok === true &&
            value?.id === id &&
            typeof end === "number" &&
            Number.isSafeInteger(end) &&
            end > now &&
            end <= now + week + 120000
          )
            return await promote(refs, now, end);
          if (record(body?.error)?.code !== "UNKNOWN_COMMAND")
            throw integrity();
        }
        if (status < 500) {
          save({ since: r.since, retry: now + 86400000 });
          await dropStaged(refsOf((k) => refs[k]!));
        }
        warn(failure);
        return old;
      } catch {
        warn(failure);
        return accepted;
      } finally {
        held.release();
      }
    },
    lookup(key, nowMs) {
      const all = load();
      const found = all[keyOf(key)];
      if (
        found === undefined ||
        (found.expiresAt !== undefined && Date.parse(found.expiresAt) <= nowMs)
      )
        return undefined;
      return {
        ...(found.expiresAt && options.renewal
          ? { renewal: renewals(all)[keyOf(key)] }
          : {}),
        id: found.id,
        token: found.token,
        device: found.device,
        ...(found.expiresAt === undefined
          ? {}
          : { expiresAt: found.expiresAt }),
        ...(found.session === undefined ? {} : { session: found.session }),
      };
    },
    async snapshot(key, device, id) {
      const all = load();
      const { resolveChangingCredential } =
        await import("./cloud-credential.ts");
      const entries: CredentialSnapshotEntry[] = [];
      const target = {
        identity: key.identity,
        project: key.project,
        device,
        id,
      };
      for (const [name, entry] of matching(all, target)) {
        let resolved: string | undefined;
        let stored = entry;
        let first = true;
        try {
          resolved = (
            await resolveChangingCredential(() => {
              const next = first
                ? entry
                : matching(load(), target).find(([k]) => k === name)?.[1];
              first = false;
              if (next) stored = next;
              return next;
            }, options.handles)
          ).token;
        } catch {
          resolved = undefined;
        }
        entries.push({
          key: name,
          token: stored.token,
          ...(resolved === undefined ? {} : { resolved }),
        });
      }
      return entries;
    },
    async renewalMayRecover(key, id, http, signal) {
      const all = load();
      const name = keyOf(key);
      const entry = all[name];
      if (!entry || entry.id !== id) return true;
      const pending = renewalOf(all, name)?.pending;
      if (!pending) return false;
      if (http.origin !== key.origin || http.project !== key.project)
        return true;
      const { resolveStoredCredential } = await import("./cloud-credential.ts");
      const candidate = await resolveStoredCredential(
        { ...entry, token: pending },
        options.handles,
      );
      const answer = await http.capabilities(candidate.token, signal);
      return (
        answer.kind !== "refused" ||
        !["AUTH_INVALID", "AUTH_REVOKED", "AUTH_EXPIRED"].includes(
          answer.code,
        ) ||
        renewalOf(load(), name)?.pending !== pending
      );
    },
    pending(key) {
      return options.renewal
        ? renewalOf(load(), keyOf(key))?.pending
        : undefined;
    },
    lookupProject(key, nowMs) {
      const text = files.read(PROJECT_CREDENTIAL_FILE);
      const found =
        text === undefined
          ? undefined
          : parseProjectFile(text)[projectKey(key.origin, key.project)];
      if (
        found === undefined ||
        isAside(found) ||
        Date.parse(found.expiresAt) <= nowMs
      )
        return undefined;
      const { origin: _origin, project: _project, ...credential } = found;
      return credential;
    },
    async saveProjects(origin, grants, merge = false) {
      return underLock("saved", async () => {
        const previous = files.read(PROJECT_CREDENTIAL_FILE);
        if (previous === undefined && grants.length === 0) return;
        const { entries: previousProjects, aside: projectsAside } = splitAside(
          previous === undefined ? {} : parseProjectFile(previous),
        );
        const next: Record<string, ProjectEntry> = {};
        for (const [name, entry] of Object.entries(previousProjects))
          if (merge || entry.origin !== origin) next[name] = entry;
        for (const grant of grants) {
          const key = projectKey(origin, grant.project);
          next[key] = parseProjectEntry(key, { origin, ...grant });
        }
        if (
          Object.values(next).filter((other) => other.origin === origin)
            .length > MAX_BOUND_PROJECTS
        )
          throw invalidInput(
            `This device already has ${MAX_BOUND_PROJECTS} projects bound to this Forge cloud; unbind one before binding another`,
          );
        const previousCredentialsText = files.read(CREDENTIAL_FILE);
        const { entries: previousCredentials, aside: credentialsAside } =
          splitAside(
            previousCredentialsText === undefined
              ? {}
              : parseFile(previousCredentialsText),
          );
        const staged: string[] = [];
        let committed = false;
        try {
          const prepared = await prepareMigration(
            previousCredentials,
            next,
            previousCredentials,
            previousProjects,
            staged,
          );
          if (prepared === undefined) {
            writeProjects(previous, next, projectsAside);
            return;
          }
          writeProjects(previous, prepared.projects, projectsAside);
          const credentialsText = serialize(
            prepared.credentials,
            credentialsAside,
          );
          try {
            if (
              credentialsText !== previousCredentialsText &&
              (previousCredentialsText !== undefined ||
                Object.keys(prepared.credentials).length > 0)
            )
              persist(
                previousCredentialsText,
                prepared.credentials,
                credentialsAside,
              );
          } catch (error) {
            restoreProjects(previous);
            throw error;
          }
          committed = true;
          await bestEffortCleanup(prepared.superseded);
        } finally {
          if (!committed) await dropStaged(staged, true);
        }
      });
    },
    associations(identity) {
      return Object.values(load())
        .filter((entry) => entry.identity === identity)
        .map(({ origin, project }) => ({ origin, identity, project }));
    },
    boundForOrigin(origin) {
      return Object.values(load())
        .filter((entry) => entry.origin === origin)
        .map(({ identity, project }) => ({ origin, identity, project }));
    },
    save,
    replace: (entry, bind, guard, attended) =>
      save(entry, bind, guard, undefined, undefined, true, undefined, attended),
    async remove(key, removal) {
      return underLock(
        "removed",
        async () => {
          removal.checkActive();
          const previous = files.read(CREDENTIAL_FILE);
          const { entries: saved, aside } = splitAside(
            previous === undefined ? {} : parseFile(previous),
          );
          const name = keyOf(key);
          const keep = removal.usedElsewhere?.() === true;
          const tokenId = keep ? undefined : saved[name]?.id;
          removal.checkBinding(tokenId);
          if (keep) {
            removal.checkActive();
            removal.removeBinding(undefined);
            return undefined;
          }
          const names = Object.keys(saved).filter(
            (other) =>
              other === name ||
              (removal.everyLogin === true &&
                saved[other]!.identity === key.identity),
          );
          const origins = new Set([
            key.origin,
            ...names.map((other) => saved[other]!.origin),
          ]);
          const droppedHandles = [
            ...waitingHandles(renewals(saved), names),
            ...names.map((other) =>
              credentialTokenHandle(saved[other]!.token, saved[other]!.id),
            ),
          ];
          const projectsText = files.read(PROJECT_CREDENTIAL_FILE);
          const projectHandles =
            projectsText === undefined
              ? []
              : Object.values(
                  splitAside(parseProjectFile(projectsText)).entries,
                )
                  .filter((entry) => origins.has(entry.origin))
                  .map((entry) => credentialTokenHandle(entry.token, entry.id))
                  .filter((handle): handle is string => handle !== undefined);
          const dropped = dropProjects(origins);
          try {
            if (names.length > 0) {
              for (const other of names) delete saved[other];
              removal.checkActive();
              persist(previous, saved, aside);
            }
            try {
              removal.checkActive();
              removal.removeBinding(tokenId);
            } catch (error) {
              if (names.length > 0 && previous !== undefined) recover(previous);
              throw error;
            }
          } catch (error) {
            restoreProjects(dropped);
            throw error;
          }
          const removedHandles = [...droppedHandles, ...projectHandles].filter(
            (handle): handle is string => handle !== undefined,
          );
          await bestEffortCleanup(removedHandles, [name, ...names]);
          return tokenId;
        },
        removal.checkActive,
      );
    },
    async removeByIdentity(
      identity,
      usedElsewhere = () => false,
      checkActive?: () => void,
    ) {
      return underLock(
        "removed",
        async () => {
          const previous = files.read(CREDENTIAL_FILE);
          if (previous === undefined) return undefined;
          const { entries: saved, aside } = splitAside(parseFile(previous));
          const names = Object.keys(saved).filter(
            (name) =>
              saved[name]?.identity === identity &&
              !usedElsewhere(saved[name].origin),
          );
          if (names.length === 0) return undefined;
          const tokenId = saved[names[0]!]!.id;
          const origins = new Set(names.map((name) => saved[name]!.origin));
          const projectsText = files.read(PROJECT_CREDENTIAL_FILE);
          const removedHandles = [
            ...waitingHandles(renewals(saved), names),
            ...names.map((name) =>
              credentialTokenHandle(saved[name]!.token, saved[name]!.id),
            ),
            ...(projectsText === undefined
              ? []
              : Object.values(
                  splitAside(parseProjectFile(projectsText)).entries,
                )
                  .filter((entry) => origins.has(entry.origin))
                  .map((entry) =>
                    credentialTokenHandle(entry.token, entry.id),
                  )),
          ].filter((handle): handle is string => handle !== undefined);
          for (const name of names) delete saved[name];
          checkActive?.();
          const dropped = dropProjects(origins);
          try {
            persist(previous, saved, aside);
          } catch (error) {
            restoreProjects(dropped);
            throw error;
          }
          await bestEffortCleanup(removedHandles, names);
          return tokenId;
        },
        checkActive,
      );
    },
  };

  function save(entry: CredentialEntry): Promise<void>;
  function save(
    entry: CredentialEntry,
    bind: BindingWrite,
    guard?: Guard,
    ownEarlier?: OriginTest,
    acceptHostChange?: string,
    replacing?: boolean,
    onPinCheck?: (result: PinCheckResult) => void,
    attended?: boolean,
    expected?: CredentialSnapshot,
    boundHere?: boolean,
  ): Promise<ReturnType<BindingWrite>>;
  function save(
    entry: CredentialEntry,
    bind?: BindingWrite,
    guard?: Guard,
    ownEarlier: OriginTest = () => false,
    acceptHostChange?: string,
    replacing = false,
    onPinCheck?: (result: PinCheckResult) => void,
    attended = false,
    expected?: CredentialSnapshot,
    boundHere?: boolean,
  ): Promise<ReturnType<BindingWrite> | void> {
    return underLock("saved", async () => {
      const previous = files.read(CREDENTIAL_FILE);
      const { entries: saved, aside: credentialsAside } = splitAside(
        previous === undefined ? {} : parseFile(previous),
      );
      if (expected !== undefined) {
        const before = new Map(expected.map((item) => [item.key, item]));
        const { resolveStoredCredential } =
          await import("./cloud-credential.ts");
        for (const [name, other] of matching(saved, entry)) {
          const prior = before.get(name);
          if (prior !== undefined && other.token === prior.token) continue;
          let resolved: string | undefined;
          try {
            resolved = (await resolveStoredCredential(other, options.handles))
              .token;
          } catch {
            resolved = undefined;
          }
          if (
            resolved === undefined ||
            (resolved !== entry.token &&
              (prior === undefined || resolved !== prior.resolved))
          )
            throw conflict(
              "The device token was renewed meanwhile. Nothing was changed.",
              resolved !== undefined &&
                boundHere !== false &&
                Object.hasOwn(saved, keyOf(entry))
                ? "The saved connection for this checkout still works."
                : "A new token is needed from the home; mint one and run forge remote connect again.",
            );
        }
      }
      const previousPinsText = files.read(HOST_PIN_FILE);
      const pins: HostPinFile =
        previousPinsText === undefined
          ? { schema: 1 as const, hosts: {}, projects: {} }
          : parseHostPinFile(previousPinsText);
      const { enrollment, origin, project } = entry;
      const pinCheck = checkPin(
        pinFor(pins, entry),
        enrollment && {
          ...enrollment.binding,
          signingPublicKey: enrollment.signingPublicKey,
        },
        entry,
        acceptHostChange,
        attended,
      );
      if (enrollment) {
        const { projectId, zoneId, assignmentGeneration } = enrollment.binding;
        pins.hosts[origin] = enrollment.signingPublicKey;
        pins.projects[projectKey(origin, project)] = {
          projectId,
          zoneId,
          assignmentGeneration,
        };
      }
      const conflicting = Object.entries(saved).filter(
        ([, other]) =>
          other.identity === entry.identity &&
          (other.origin !== entry.origin || other.project !== entry.project),
      );
      if (
        !replacing &&
        !conflicting.every(([, other]) => isSiblingTunnel(other, entry))
      )
        throw conflict(
          "Another login already saved this project's credential for a different Forge cloud origin or project",
        );
      const { renewal, ...plain } = entry;
      const next = {
        ...saved,
        [keyOf(entry)]: parseEntry(keyOf(entry), asStored(plain)),
      };
      for (const [name, other] of conflicting)
        if (replacing || ownEarlier(other.origin)) delete next[name];
      if (
        !Object.hasOwn(saved, keyOf(entry)) &&
        Object.values(next).filter((other) => other.origin === entry.origin)
          .length > MAX_BOUND_PROJECTS
      )
        throw invalidInput(
          `This device already has ${MAX_BOUND_PROJECTS} projects bound to this Forge cloud; unbind one before binding another`,
        );
      const previousProjectsText = files.read(PROJECT_CREDENTIAL_FILE);
      let previousProjects: Record<string, ProjectEntry> = {};
      let projectsAside: Record<string, ProjectEntry> = {};
      let projectsReadable = true;
      if (previousProjectsText !== undefined) {
        try {
          ({ entries: previousProjects, aside: projectsAside } = splitAside(
            parseProjectFile(previousProjectsText),
          ));
        } catch {
          projectsReadable = false;
        }
      }
      const staged: string[] = [];
      let committed = false;
      let projectWriteAttempted = false;
      try {
        const prepared = await prepareMigration(
          next,
          previousProjects,
          saved,
          projectsReadable ? previousProjects : {},
          staged,
        );
        const rollbackCredential = (
          previousBytes: string | undefined,
        ): void => {
          if (previousBytes !== undefined) {
            recover(previousBytes);
            return;
          }
          try {
            files.write(CREDENTIAL_FILE, serialize({}));
            if (files.read(CREDENTIAL_FILE) !== serialize({}))
              throw integrity();
          } catch {
            throw integrity();
          }
        };
        const credentials = prepared?.credentials ?? next;
        let savedRenewal = renewal;
        let states: States | undefined;
        let abandoned: string[] = [];
        try {
          states = renewals(
            saved,
            true,
            renewal !== undefined || expected !== undefined,
            renewal === undefined,
          );
        } catch {
          if (expected !== undefined) throw integrity();
          warn("Could not save device renewal state.");
        }
        if (states) {
          const name = keyOf(entry);
          abandoned = waitingHandles(
            states,
            Object.keys(saved).filter(
              (k) => k === name || !Object.hasOwn(next, k),
            ),
          );
          if (expected !== undefined) {
            const self = keyOf(entry);
            let best = -Infinity;
            for (const [name] of matching(saved, entry)) {
              const s = states[name];
              if (s?.pending === undefined || s.sent === undefined) continue;
              const rank = name === self ? Infinity : s.sent;
              if (rank <= best) continue;
              best = rank;
              savedRenewal = {
                ...(renewal ?? { since: s.since }),
                pending: s.pending,
                sent: s.sent,
              };
            }
          }

          if (
            (savedRenewal || states[name]) &&
            (!saved[name] ||
              fingerprint(saved[name]) !== fingerprint(credentials[name]!))
          ) {
            writeStates(states, {
              name,
              fingerprint: fingerprint(credentials[name]!),
              state: savedRenewal ? { ...savedRenewal, id: entry.id } : null,
            });
          }
        }
        const exit = guard?.();
        let pinWritten = false;
        let persisted = false;
        let projectsWritten = false;
        let bound: ReturnType<BindingWrite> | undefined;
        try {
          exit?.verify?.();
          if (enrollment) pinWritten = writeHostPins(previousPinsText, pins);
          persist(previous, prepared?.credentials ?? next, credentialsAside);
          persisted = true;
          if (
            prepared !== undefined &&
            projectsReadable &&
            previousProjectsText !== undefined
          ) {
            projectWriteAttempted = true;
            writeProjects(
              previousProjectsText,
              prepared.projects,
              projectsAside,
            );
            projectsWritten = true;
          }
          bound = bind?.();
        } catch (error) {
          let rollbackError: ForgeFailure | undefined;
          const tryRollback = (step: () => void): void => {
            try {
              step();
            } catch (err) {
              rollbackError ??=
                err instanceof ForgeFailure ? err : pinIntegrity();
            }
          };
          if (projectsWritten)
            tryRollback(() => restoreProjects(previousProjectsText));
          if (persisted) tryRollback(() => rollbackCredential(previous));
          const failure = rollbackError ?? error;
          if (pinWritten) throw withKeptHostKey(failure);
          throw failure;
        } finally {
          exit?.();
        }
        committed = prepared !== undefined;
        try {
          if (states)
            writeRenewal(
              credentials,
              keyOf(entry),
              savedRenewal,
              undefined,
              undefined,
              renewal !== undefined || expected !== undefined,
            );
        } catch {
          warn("Could not save device renewal state.");
        }
        await dropStaged(abandoned);
        onPinCheck?.(pinCheck);
        if (prepared !== undefined)
          await bestEffortCleanup(prepared.superseded);
        return bound;
      } finally {
        if (!committed) await dropStaged(staged, true, projectWriteAttempted);
      }
    });
  }

  function writeHostPins(prev: string | undefined, next: HostPinFile): boolean {
    const text = serializeHostPins(next);
    if (text === prev) return false;
    if (Buffer.byteLength(text) > FILE_LIMIT) throw pinIntegrity();
    parseHostPinFile(text);
    files.write(HOST_PIN_FILE, text);
    if (files.read(HOST_PIN_FILE) !== text) throw pinIntegrity();
    return true;
  }

  function writeProjects(
    previous: string | undefined,
    next: Record<string, ProjectEntry>,
    aside: Readonly<Record<string, ProjectEntry>> = {},
  ): void {
    const text = serialize(next, aside);
    if (text === previous) return;
    if (Buffer.byteLength(text) > FILE_LIMIT) throw integrity();
    try {
      files.write(PROJECT_CREDENTIAL_FILE, text);
      if (files.read(PROJECT_CREDENTIAL_FILE) !== text) throw integrity();
    } catch (error) {
      restoreProjects(previous);
      throw error;
    }
  }

  function restoreProjects(previous: string | undefined): void {
    if (previous === undefined) return;
    try {
      files.write(PROJECT_CREDENTIAL_FILE, previous);
      if (files.read(PROJECT_CREDENTIAL_FILE) !== previous) throw integrity();
    } catch {
      throw integrity();
    }
  }

  function dropProjects(origins: ReadonlySet<string>): string | undefined {
    const previous = files.read(PROJECT_CREDENTIAL_FILE);
    if (previous === undefined) return undefined;
    const { entries, aside } = splitAside(parseProjectFile(previous));
    const kept = Object.fromEntries(
      Object.entries(entries).filter(([, entry]) => !origins.has(entry.origin)),
    );
    if (Object.keys(kept).length === Object.keys(entries).length)
      return undefined;
    writeProjects(previous, kept, aside);
    return previous;
  }

  async function underLock<T>(
    verb: "saved" | "removed",
    run: () => T | Promise<T>,
    checkActive?: () => void,
  ): Promise<T> {
    const held = await lock(checkActive);
    try {
      return await run();
    } catch (error) {
      throw error instanceof ForgeFailure
        ? error
        : new ForgeFailure({
            code: "UNAVAILABLE",
            message: `The cloud credential could not be ${verb}`,
            retry: "never",
          });
    } finally {
      held.release();
    }
  }

  function persist(
    previous: string | undefined,
    next: Record<string, CredentialEntry>,
    aside: Readonly<Record<string, CredentialEntry>> = {},
  ): void {
    const text = serialize(next, aside);
    if (Buffer.byteLength(text) > FILE_LIMIT) throw integrity();
    parseFile(text);
    try {
      files.write(CREDENTIAL_FILE, text);
      if (files.read(CREDENTIAL_FILE) !== text) throw integrity();
    } catch (error) {
      if (previous !== undefined) recover(previous);
      else
        try {
          files.write(CREDENTIAL_FILE, serialize({}));
        } catch {
          throw error;
        }
      throw error;
    }
  }

  /**
   * Put the previous valid document back. The restore goes through the same checked write as any other
   * replace, so a destination that is unsafe is never overwritten; then the previous bytes are kept
   * in a private, verified backup beside it and the failure is an integrity refusal.
   */
  function recover(previous: string): void {
    let current: string | undefined;
    try {
      current = files.read(CREDENTIAL_FILE);
    } catch {
      current = undefined;
    }
    if (current === previous) return;
    try {
      files.write(CREDENTIAL_FILE, previous);
      if (files.read(CREDENTIAL_FILE) === previous) return;
    } catch {
      // Fall through to the backup.
    }
    const kept = (() => {
      try {
        files.write(BACKUP_FILE, previous);
        return files.read(BACKUP_FILE) === previous;
      } catch {
        return false;
      }
    })();
    throw new ForgeFailure({
      code: "ACCOUNT_INTEGRITY",
      message: kept
        ? "The previous cloud credentials could not be restored; they are kept in a private backup"
        : "The previous cloud credentials could not be restored",
      retry: "never",
      repair: kept
        ? "Check ~/.forge/cloud is yours and private, then move credentials.backup.json over credentials.json, or remove both and log in again."
        : "Check ~/.forge/cloud is yours and private, or remove credentials.json and log in again.",
    });
  }
}

function parseBinding(path: BindingPath, bytes: Uint8Array): CloudBinding {
  let value: Record<string, unknown> | undefined;
  try {
    value = record(JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    throw invalidInput(`${path} is not valid JSON`);
  }
  if (
    value === undefined ||
    !exactly(value, ["schema", "identity", "origin", "project"])
  )
    throw invalidInput(
      `${path} must be an object with only schema, identity, origin and project`,
    );
  const { schema, identity, origin, project } = value;
  if (
    schema !== 1 ||
    typeof identity !== "string" ||
    !PROJECT_ID_PATTERN.test(identity) ||
    typeof origin !== "string" ||
    typeof project !== "string"
  )
    throw invalidInput(`${path} has a field that is not valid`);
  return {
    schema: 1,
    identity,
    origin: validateStoredOrigin(origin),
    project: validateProject(project),
  };
}

const sameBinding = (one: CloudBinding, other: CloudBinding): boolean =>
  one.identity === other.identity &&
  one.origin === other.origin &&
  one.project === other.project;

const onThisDevice = (shared: CloudBinding, origin: string): CloudBinding =>
  isDeviceOrigin(shared.origin) && isDeviceOrigin(origin)
    ? { ...shared, origin }
    : shared;

export function readBinding(root: string): CloudBinding | undefined {
  return readBindingSnapshot(root)?.binding;
}

function readBindingBytes(root: string, path: BindingPath) {
  try {
    const kind = entryKind(root, path);
    if (kind === "missing") return undefined;
    if (kind !== "file") throw new Error("not a plain file");
    return nodeConfigFiles(root).read(path, BINDING_LIMIT);
  } catch {
    throw invalidInput(`${path} is not a plain file Forge can read safely`);
  }
}

function readBindingAt(
  root: string,
  path: BindingPath,
): BindingSnapshot | undefined {
  const bytes = readBindingBytes(root, path);
  return bytes === undefined
    ? undefined
    : { path, binding: parseBinding(path, bytes), bytes };
}

export const readRemovableBinding = (
  root: string,
): BindingSnapshot | undefined =>
  readBindingAt(root, LOCAL_BINDING_PATH) ?? readBindingAt(root, BINDING_PATH);

export function readBindingSnapshot(root: string): BindingSnapshot | undefined {
  const used = readRemovableBinding(root);
  const shared = readBindingAt(root, BINDING_PATH)?.binding;
  if (
    used !== undefined &&
    shared !== undefined &&
    !sameBinding(onThisDevice(shared, used.binding.origin), used.binding)
  )
    throw new ForgeFailure({
      code: "INPUT_CONFLICT",
      message: `${BINDING_PATH} names ${shared.project} at ${shared.origin}, but this device's ${LOCAL_BINDING_PATH} names ${used.binding.project} at ${used.binding.origin}`,
      retry: "never",
      repair: `To use the server in ${BINDING_PATH}, run forge remote disconnect, then forge auth login. To keep this device's server, ask the owner to correct ${BINDING_PATH}.`,
    });
  return used;
}

export function bindingFor(
  root: string,
  origin: string | undefined,
): CloudBinding | undefined {
  const used = readBindingSnapshot(root);
  return used?.path === BINDING_PATH && origin !== undefined
    ? onThisDevice(used.binding, origin)
    : used?.binding;
}

const usedPath = (root: string): BindingPath =>
  readBindingBytes(root, LOCAL_BINDING_PATH) === undefined
    ? BINDING_PATH
    : LOCAL_BINDING_PATH;

export function checkBindingBytes(root: string, expected: Uint8Array): void {
  const path = usedPath(root);
  const current = readBindingBytes(root, path);
  if (current === undefined || !Buffer.from(current).equals(expected))
    throw removeConflict(path);
}

const bindingPath = (origin: string): BindingPath =>
  isDeviceOrigin(origin) ? LOCAL_BINDING_PATH : BINDING_PATH;

/** Create the binding once. An identical existing one is fine; any other is never changed. */
export function writeBinding(
  root: string,
  binding: CloudBinding,
): "created" | "unchanged" {
  const path = bindingPath(binding.origin);
  const bytes = new TextEncoder().encode(
    `${JSON.stringify(binding, null, 2)}\n`,
  );
  let created: boolean;
  try {
    created = nodeConfigFiles(root).createExclusive(path, bytes);
  } catch {
    throw invalidInput(`${path} could not be written safely`);
  }
  if (created) return "created";
  const existing = readBindingAt(root, path)?.binding;
  if (existing !== undefined && sameBinding(existing, binding))
    return "unchanged";
  throw conflict(`${path} already binds this project elsewhere`);
}

export function writeTunnelBinding(
  root: string,
  binding: CloudBinding,
  replacing = false,
): "created" | "unchanged" {
  try {
    return writeBinding(root, binding);
  } catch (error) {
    if (
      !(error instanceof ForgeFailure) ||
      error.error.code !== "INPUT_CONFLICT"
    )
      throw error;
    const path = bindingPath(binding.origin);
    const existing = readBindingAt(root, path)?.binding;
    if (
      existing === undefined ||
      existing.identity !== binding.identity ||
      (!replacing && existing.project !== binding.project) ||
      (!replacing && !isEphemeralTunnelOrigin(existing.origin)) ||
      (!replacing && !isEphemeralTunnelOrigin(binding.origin))
    )
      throw error;
    const bytes = new TextEncoder().encode(
      `${JSON.stringify(binding, null, 2)}\n`,
    );
    try {
      nodeConfigFiles(root).write(path, bytes);
    } catch {
      throw invalidInput(`${path} could not be written safely`);
    }
    return "created";
  }
}

export function moveBinding(
  root: string,
  binding: CloudBinding,
): "created" | "unchanged" {
  const written = writeTunnelBinding(root, binding, true);
  const other = readBindingAt(
    root,
    isDeviceOrigin(binding.origin) ? BINDING_PATH : LOCAL_BINDING_PATH,
  );
  if (
    other !== undefined &&
    !sameBinding(onThisDevice(other.binding, binding.origin), binding)
  )
    removeBinding(root, other.bytes, other.path);
  return written;
}

export function removeBinding(
  root: string,
  expected: Uint8Array,
  path: BindingPath = usedPath(root),
): void {
  try {
    nodeConfigFiles(root, { requireExistingRemove: true }).remove(
      path,
      expected,
    );
  } catch (error) {
    if (error instanceof ForgeFailure) throw error;
    throw invalidInput(`${path} could not be removed safely`);
  }
}

/** The origin and project a login targets, or a refusal when it would change an established binding. */
export function resolveTarget(
  given: { readonly origin?: string; readonly project?: string },
  identity: string,
  binding: CloudBinding | undefined,
  associations: readonly CredentialKey[],
): { readonly origin: string; readonly project: string } {
  const matches =
    binding === undefined &&
    given.origin !== undefined &&
    given.project === undefined
      ? associations.filter(
          (a) => a.identity === identity && a.origin === given.origin,
        )
      : [];
  const matched = matches.length === 1 ? matches[0] : undefined;
  const input =
    matched === undefined ? given : { ...given, project: matched.project };
  const { origin = "", project = "" } = binding ?? input;
  const pairs = new Map(
    associations
      .filter((a) => !isSiblingTunnel(a, { origin, project }))
      .map((a) => [`${a.origin}|${a.project}`, a] as const),
  );
  const established =
    binding !== undefined
      ? binding
      : pairs.size === 1
        ? [...pairs.values()][0]
        : undefined;
  if (binding !== undefined && binding.identity !== identity)
    throw conflict(
      `The binding in ${LOCAL_BINDING_PATH} or ${BINDING_PATH} belongs to a different project identity`,
      `Restore the ${BINDING_PATH} or .forge/project.json that belongs to this project, or delete a ${LOCAL_BINDING_PATH} copied from another one, then connect again.`,
    );
  if (
    pairs.size > 1 ||
    (binding !== undefined &&
      [...pairs.values()].some(
        (a) => a.origin !== binding.origin || a.project !== binding.project,
      ))
  )
    throw conflict(
      binding === undefined &&
        given.origin !== undefined &&
        given.project === undefined &&
        [...pairs.values()].every((saved, _, [first]) =>
          isSiblingTunnel(saved, {
            origin: given.origin!,
            project: first!.project,
          }),
        )
        ? "The saved logins name different servers or projects. Specify --project with --origin."
        : "The saved cloud credentials and the binding name different servers or projects",
    );
  if (established === undefined) {
    if (input.origin === undefined || input.project === undefined)
      throw invalidInput(
        "The first login needs --origin and --project to say which Forge cloud project to bind",
      );
    return { origin: input.origin, project: input.project };
  }
  if (input.project !== undefined && input.project !== established.project)
    throw conflict(
      "This project is already bound to another Forge cloud origin or project",
    );
  if (input.origin !== undefined && input.origin !== established.origin) {
    const rotation =
      isEphemeralTunnelOrigin(input.origin) &&
      isEphemeralTunnelOrigin(established.origin);
    if (!rotation)
      throw conflict(
        "This project is already bound to another Forge cloud origin or project",
      );
    return { origin: input.origin, project: established.project };
  }
  return { origin: established.origin, project: established.project };
}
