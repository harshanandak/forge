import {
  homeOrDeviceRoot,
  privateLocation,
} from "../adapters/fs/private-location.ts";
import { fullyAbsolute, resolveOutside } from "./resolve-outside.ts";
import { hostNodeExecutable } from "../adapters/process/resolve.ts";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, relative } from "node:path";
import { cpus, freemem } from "node:os";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import {
  createDesktopLauncher,
  createProcessPort,
  processStartTime,
  ProcessSpawnError,
} from "../adapters/process/index.ts";
import { createProcessHandoff } from "../adapters/process/handoff.ts";
import { createRunnerOutput } from "../adapters/runner-output/index.ts";
import {
  checkoutScopeRoot as gitCheckoutScopeRoot,
  gitAuthorityLayout,
  mainCheckoutPath,
  nearestCheckoutRoot,
  originRepositoryName,
  sameStorePath,
} from "../adapters/vcs-git/index.ts";
import { nodeConfigFiles } from "../adapters/fs/index.ts";
import type { DetectionObservation } from "../generated/types.ts";
import type { RunnerOutputPort } from "../ports/runner-output.ts";
import type { SupervisionOptions } from "../adapters/process/supervision.ts";
import type { CloneFilesService } from "../adapters/fs/clone-files.ts";
import type {
  ProcessPort,
  ProcessResult,
  ResolvedExecutable,
  SpawnOptions,
} from "../ports/process.ts";
import type { OwnedHandle } from "../ports/lifetime.ts";
import type { ServiceScope } from "../core/runtime/index.ts";
import { ForgeFailure } from "../contract/failure.ts";
import { inputError } from "../contract/input-error.ts";
import { type JsonSchema, validateWithSchema } from "../contract/schema.ts";
import { interfaceSatisfies } from "../contract/version.ts";
import { requireCheck, type ReceiptSummary } from "../registration.ts";
import type { StateClient } from "../ports/state.ts";
import { yamlConfigCodec } from "../adapters/config-yaml/index.ts";
import { DEFAULT_PARSE_LIMITS } from "../contract/untrusted.ts";
import { firstPartyBlocks, firstPartyTemplates } from "./first-party.ts";
import { createDeviceFiles } from "../adapters/fs/device-identity.ts";
import type { DeviceFiles } from "../ports/device-files.ts";
import type { CloudLogin } from "../ports/cloud-login.ts";
import type { CloudLoginDeps } from "./cloud-login.ts";
import { lazy } from "./lazy.ts";
import { windowsPrivateFiles } from "../adapters/process/windows-acl.ts";
import { privateFileGuard } from "../adapters/store-sqlite/private-files.ts";

export type { CloneFilesService } from "../adapters/fs/clone-files.ts";
export type {
  RunnerOutputPort,
  OutputReport,
  ReportFormat,
} from "../ports/runner-output.ts";
export interface FileSnapshotInput {
  readonly tracked?: boolean;
  readonly paths: readonly string[];
  readonly maxBytes: number;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
}
export interface FilesService extends CloneFilesService {
  snapshot(input: FileSnapshotInput): Promise<{
    head: string;
    filesDigest: string;
    dirtyPaths?: string[];
    trackedFiles?: Record<string, string>;
  }>;
}
export interface EnvironmentService {
  readonly nodeExecutable: string | undefined;
  isAbsolute(path: string): boolean;
  readonly platform: NodeJS.Platform;
  readonly packageRoot: string;
  inherit(): Readonly<Record<string, string>>;
  select(names: readonly string[]): Readonly<Record<string, string>>;
  /** Free memory and the share of CPU time spent busy over one second, measured now. */
  load(): Promise<{
    readonly freeMemoryMb: number;
    readonly cpuBusyPercent: number;
  }>;
}
export interface CryptoService {
  sha256(text: string): string;
  randomUUID(): string;
}
export type ReceiptEvidence = {
  readonly id: string;
  readonly status: string;
  readonly subject: string;
  readonly reason?: string;
  readonly checked: readonly {
    readonly name: string;
    readonly status: string;
  }[];
};
export interface ReceiptsService {
  get(id: string): ReceiptEvidence | undefined;
  supersededBy(id: string): ReceiptEvidence | undefined;
}
/** Exposes verified evidence, never the backing namespace or its write methods. */
export function createReceiptsService(
  scope: ServiceScope,
  state: Pick<StateClient, "get" | "list">,
): ReceiptsService {
  const verify = (id: string, value: unknown): ReceiptSummary => {
    if (
      typeof value !== "object" ||
      value === null ||
      !("inputsDigest" in value) ||
      typeof value.inputsDigest !== "string" ||
      !requireCheck().verifyReceipt(value, value.inputsDigest) ||
      value.id !== id
    )
      refuse("RECEIPT_INVALID", "Receipt integrity failed");
    const rows: readonly { name?: unknown; status?: unknown }[] = Array.isArray(
      value.checked,
    )
      ? value.checked
      : [];
    return {
      id: value.id,
      status: value.status,
      subject: value.subject,
      checkedAt: value.checkedAt,
      ...(typeof value.reason === "string" &&
      value.reason.startsWith("TRACKED_INPUTS_DIRTY:")
        ? { reason: value.reason }
        : {}),
      checked: rows.flatMap((row) =>
        typeof row?.name === "string" && typeof row.status === "string"
          ? [{ name: row.name, status: row.status }]
          : [],
      ),
    };
  };
  const read = (id: string): ReceiptSummary | undefined => {
    const value = state.get(`runs/${id}`)?.value;
    return value === undefined ? undefined : verify(id, value);
  };
  const evidence = (receipt: ReceiptSummary): ReceiptEvidence =>
    Object.freeze({
      id: receipt.id,
      status: receipt.status,
      subject: receipt.subject,
      ...(receipt.reason?.startsWith("TRACKED_INPUTS_DIRTY:")
        ? { reason: receipt.reason }
        : {}),
      checked: Object.freeze(
        receipt.checked.map((row) => Object.freeze({ ...row })),
      ),
    });
  return Object.freeze({
    get(id: string) {
      active(scope);
      const receipt = read(id);
      return receipt === undefined ? undefined : evidence(receipt);
    },
    supersededBy(id: string) {
      active(scope);
      const presented = read(id);
      if (presented === undefined) return undefined;
      const targetSubject = presented.subject.toLowerCase();
      const candidates = state.list("runs/").flatMap((record) => {
        const value = record.value;
        if (typeof value !== "object" || value === null) return [];
        const row = value as Record<string, unknown>;
        if (
          typeof row.id !== "string" ||
          typeof row.subject !== "string" ||
          row.subject.toLowerCase() !== targetSubject ||
          typeof row.inputsDigest !== "string" ||
          record.key !== `runs/${row.id}` ||
          typeof row.checkedAt !== "string" ||
          !Number.isFinite(Date.parse(row.checkedAt))
        )
          return [];
        try {
          return [verify(row.id, value)];
        } catch {
          return [];
        }
      });
      const blocker = requireCheck().newestBlockingReceipt(
        presented,
        candidates,
      );
      return blocker === undefined ? undefined : evidence(blocker);
    },
  });
}
export interface ProcessService extends ProcessPort {
  readonly cwd: string;
  /** Full adapter termination, reap and drain ceiling, when supplied by the host. */
  readonly cleanupBudgetMs?: number;
}
export interface ProviderOptions {
  /** Where the device id lives; the host sets it, and cloud login needs it. */
  readonly deviceRoot?: string;
  /** Network, clock and wait seams for cloud login; tests supply them, the host leaves them out. */
  readonly cloudLogin?: Partial<
    Pick<
      CloudLoginDeps,
      | "fetch"
      | "terminal"
      | "readCode"
      | "now"
      | "wait"
      | "progress"
      | "security"
      | "process"
      | "handoff"
      | "readStdin"
      | "readTokenFile"
      | "healthCheck"
      | "pickPort"
      | "killProcess"
      | "processAlive"
      | "readyTimeoutMs"
    >
  >;
  readonly supervision?: SupervisionOptions;
  readonly maxFileBytes?: number;
  readonly env?: Readonly<Record<string, string>>;
  readonly gitEnv?: Readonly<Record<string, string>>;
  readonly processPort?: ProcessPort;
}
export interface AssemblyProviders {
  readonly processPort: ProcessPort;
  routingSource?(scope: ServiceScope): {
    read(): Promise<
      ReturnType<typeof import("./agent-config/commands.ts").routingSource>
    >;
  };
  deviceFiles?(scope: ServiceScope): DeviceFiles;
  cloudLogin?(scope: ServiceScope): CloudLogin;
  process(scope: ServiceScope): ProcessService;
  environment(scope: ServiceScope): EnvironmentService;
  crypto(scope: ServiceScope): CryptoService;
  runnerOutput(scope: ServiceScope): RunnerOutputPort;
  openFiles(
    scope: ServiceScope,
    discoveryOnly?: {
      executable: ResolvedExecutable;
      unchanged(): boolean;
    },
    onCleanupFailure?: (error: AggregateError) => void,
  ): Promise<OwnedHandle<FilesService>>;
}
interface InternalProviders extends AssemblyProviders {
  files(
    scope: ServiceScope,
    executor: ProcessPort,
  ): Promise<OwnedHandle<FilesService>>;
}

// Only cloud login talks to the cloud, so no other command loads its client.
const loadCloudLogin = lazy(() => import("./cloud-login.ts"));
const loadCloneFiles = lazy(() => import("../adapters/fs/clone-files.ts"));

/** Host cleanup ceilings, not workflow policy. No supervisor exists until a launch. */
const CLEANUP: SupervisionOptions = {
  cleanupTimeoutMs: 5000,
  pollIntervalMs: 25,
  drainTimeoutMs: 250,
  maxConcurrent: 1,
};
/** Stop the tree, await the supervisor, then drain its pipes: sequential bounds. */
export function processCleanupBudgetMs(options?: SupervisionOptions): number {
  const timing = options ?? CLEANUP;
  return 2 * timing.cleanupTimeoutMs + timing.drainTimeoutMs;
}
export function advisorySupervision(
  cleanupDeadline: number,
  options: SupervisionOptions = CLEANUP,
): SupervisionOptions {
  const cleanupTimeoutMs = Math.min(
    options.cleanupTimeoutMs,
    CLEANUP.drainTimeoutMs,
  );
  return {
    ...options,
    cleanupDeadline,
    cleanupTimeoutMs,
    pollIntervalMs: Math.min(options.pollIntervalMs, cleanupTimeoutMs),
    drainTimeoutMs: Math.min(options.drainTimeoutMs, CLEANUP.drainTimeoutMs),
  };
}
// Windows load exceeded the old 4.75 s Git window. Each of two HEAD lookups
// needs a 10 s startup window plus the process service's cleanup bound.
const SNAPSHOT_HEAD_MS = 10000;
export const SNAPSHOT_TIMEOUT_MS: number =
  2 * (SNAPSHOT_HEAD_MS + processCleanupBudgetMs());
/** An operation wrapping one snapshot also needs time to return its result. */
export const SNAPSHOT_OPERATION_TIMEOUT_MS: number = SNAPSHOT_TIMEOUT_MS + 1000;
export const DEVICE_PROJECT_STATE = "forge.device-project-state@1.0.0";
export const ASSEMBLY_PROVIDES: readonly string[] = [
  "forge.routing-source@1.0.0",
  "forge.device-files@1.0.0",
  "forge.cloud-login@1.0.0",
  "forge.state@1.0.0",
  "forge.state@2.0.0",
  "forge.process@1.0.0",
  "forge.files@1.0.0",
  "forge.environment@1.0.0",
  "forge.crypto@1.0.0",
  "forge.runner-output@1.0.0",
  "forge.project-state@1.0.0",
  "forge.project-state@2.0.0",
  DEVICE_PROJECT_STATE,
  "forge.receipts@1.0.0",
  "forge.memory-search@1.0.0",
  "forge.artifact-store@1.0.0",
];
export function assemblyProvides(required: string): boolean {
  return ASSEMBLY_PROVIDES.some((provided) =>
    interfaceSatisfies(provided, required),
  );
}
function refuse(code: string, message: string): never {
  throw new ForgeFailure({ code, message, retry: "never" });
}
function timeLeft(scope: ServiceScope): number {
  return scope.deadline - (scope.deadlineNow ?? Date.now)();
}
function active(scope: ServiceScope): void {
  if (scope.signal.aborted)
    refuse("SERVICE_EXPIRED", "Invocation was cancelled");
  if (timeLeft(scope) <= 0)
    refuse("INVOCATION_TIMEOUT", "Invocation deadline exceeded");
}

/** The runtime also wraps this capability, drains pending calls and revokes cached methods. */
export function createProcessService(
  port: ProcessPort,
  scope: ServiceScope,
  cwd: string,
  supervision?: SupervisionOptions,
): ProcessService {
  return {
    capability: "forge.process/v1",
    cwd,
    cleanupBudgetMs: processCleanupBudgetMs(supervision),
    ...(port.containment
      ? {
          containment: () => {
            active(scope);
            return port.containment!();
          },
        }
      : {}),
    resolve(executable, environment) {
      active(scope);
      return port.resolve(executable, environment);
    },
    async run(executable, args, options: SpawnOptions) {
      active(scope);
      if (!scope.effects.includes("external:process"))
        refuse(
          "EFFECT_UNDECLARED",
          "Launching a process requires external:process on this operation",
        );
      const signal = options.signal
        ? AbortSignal.any([scope.signal, options.signal])
        : scope.signal;
      return port.run(executable, args, {
        ...options,
        signal,
        timeoutMs: Math.min(
          options.timeoutMs,
          Math.max(1, Math.floor(timeLeft(scope))),
        ),
        containment: scope.processContainment,
      });
    },
  };
}

/** Names clone discovery may pass to git. Tokens, GH_*, GIT_* and credential paths are never among them. */
const DISCOVERY_ENV = new Set([
  "PATH",
  "PATHEXT",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "TEMP",
  "TMP",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "TERM",
  "TZ",
  "XDG_CONFIG_HOME",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
]);

export { fullyAbsolute, resolveOutside };

export interface GitScope {
  readonly project: { readonly lexical: string; readonly real: string };
  readonly lane: { readonly lexical: string; readonly real: string };
}
/** The caller supplies the project and lane spellings before canonicalization. */
export function createGitScope(
  project: string,
  lane: string = project,
): GitScope {
  const pair = (lexical: string) => {
    let real: string;
    try {
      real = realpathSync.native(lexical);
    } catch {
      refuse(
        "UNAVAILABLE",
        `Cannot canonicalize Git scope root ${lexical}. Restore access before retrying.`,
      );
    }
    return Object.freeze({ lexical, real });
  };
  return Object.freeze({ project: pair(project), lane: pair(lane) });
}
/** Invocation-local pin: an added target can broaden exclusions, never narrow the original scope. */
export function gitCapability(
  executor: ProcessPort,
  environment: Readonly<Record<string, string>>,
  input: GitScope,
): { executable(target?: GitScope): ReturnType<ProcessPort["resolve"]> } {
  const scope = Object.freeze({
    project: Object.freeze({ ...input.project }),
    lane: Object.freeze({ ...input.lane }),
  });
  const env = Object.freeze({ ...environment });
  const roots = (value: GitScope) => [
    value.project.lexical,
    value.project.real,
    value.lane.lexical,
    value.lane.real,
  ];
  const valid = (value: GitScope) =>
    [value.project, value.lane].every(
      (pair) =>
        fullyAbsolute(pair.lexical) &&
        fullyAbsolute(pair.real) &&
        relative(realpathSync.native(pair.lexical), pair.real) === "",
    );
  const unavailable = (): ReturnType<ProcessPort["resolve"]> => ({
    kind: "unavailable",
    reason: "Scoped Git is unavailable",
    remedy: "Use an absolute PATH entry outside the project and lane.",
  });
  let pin: ReturnType<ProcessPort["resolve"]>;
  let lexical = "";
  try {
    pin = valid(scope)
      ? resolveOutside(executor, "git", env, roots(scope), {
          selected(path) {
            lexical = path;
          },
        })
      : unavailable();
  } catch {
    pin = unavailable();
  }
  return Object.freeze({
    executable(target = scope): ReturnType<ProcessPort["resolve"]> {
      try {
        if (!valid(scope) || !valid(target)) return unavailable();
        if (pin.kind !== "resolved") return pin;
        const checked = resolveOutside(executor, lexical, env, [
          ...roots(scope),
          ...roots(target),
        ]);
        if (checked.kind !== "resolved") return checked;
        return checked.path === pin.path ? pin : unavailable();
      } catch {
        return unavailable();
      }
    },
  });
}

function hostEnv(options: ProviderOptions): Readonly<Record<string, string>> {
  return Object.freeze({
    ...(options.env ??
      Object.fromEntries(
        Object.entries(process.env).filter(
          (entry): entry is [string, string] => entry[1] !== undefined,
        ),
      )),
  });
}

const gitDiscovery = new Map<string, Promise<void>>();
function gitOptions(
  options: ProviderOptions,
  key: string,
  opening?: AbortSignal,
) {
  const port =
    options.processPort ??
    createProcessPort({
      supervision: options.supervision ?? CLEANUP,
    });
  return {
    process: {
      ...port,
      async run(...args: Parameters<ProcessPort["run"]>) {
        const [exe, argv, spawn] = args;
        const previous = gitDiscovery.get(key) ?? Promise.resolve();
        const pending = previous.then(() => {
          opening?.throwIfAborted();
          return port.run(
            exe,
            argv,
            opening ? { ...spawn, signal: opening } : spawn,
          );
        });
        const tail = pending.then(
          () => undefined,
          () => undefined,
        );
        gitDiscovery.set(key, tail);
        try {
          return await pending;
        } catch (error) {
          // A busy supervisor says nothing about the repository's identity.
          if (
            error instanceof ProcessSpawnError &&
            error.code === "PROCESS_LIMIT_EXCEEDED"
          )
            throw new ForgeFailure({
              code: error.code,
              message: "Process capacity is unavailable for Git discovery",
              retry: "never",
            });
          throw error;
        } finally {
          if (gitDiscovery.get(key) === tail) gitDiscovery.delete(key);
        }
      },
    },
    env: options.gitEnv ?? hostEnv(options),
    timeoutMs: 10000,
    maxOutputBytes: 16384,
  };
}

/** Where project state lives: in a linked git worktree, the same folder in the main working tree. */
export function projectStateRoot(
  root: string,
  options: ProviderOptions = {},
  signal?: AbortSignal,
): Promise<string> {
  return mainCheckoutPath(root, gitOptions(options, root, signal));
}

/**
 * Where the committed project manifest lives: the nearest checkout root, so a call from a nested
 * folder reads the same file. A linked worktree has its own checked-out copy. Outside git, `root`.
 */
export function projectManifestRoot(root: string): string {
  return nearestCheckoutRoot(root) ?? root;
}

export function projectAuthorityRoots(
  root: string,
  stateRoot?: string,
): ReturnType<typeof gitAuthorityLayout> {
  try {
    const layout = gitAuthorityLayout(root, (base, path) => {
      const maxBytes = path === "config" ? 1024 * 1024 : 4_096;
      const bytes = nodeConfigFiles(base, { strict: true }).read(
        path,
        maxBytes,
      );
      return (
        bytes &&
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
      );
    });
    if (stateRoot !== undefined && !sameStorePath(layout.store, stateRoot))
      throw new Error(
        "Git authority changed after state location was selected",
      );
    return layout;
  } catch {
    throw new ForgeFailure({
      code: "CONTEXT_MISSING",
      message:
        "Cannot verify the checkout that owns this project's shared state.",
      missing: ["project"],
      retry: "never",
      repair:
        "Check the Git worktree metadata and reopen Forge from the checkout.",
    });
  }
}

/** The nearest checkout's shared root for device scope fallback; undefined outside git. */
export function checkoutScopeRoot(
  root: string,
  options: ProviderOptions = {},
  signal?: AbortSignal,
): Promise<string | undefined> {
  return gitCheckoutScopeRoot(root, gitOptions(options, root, signal));
}

/** A name as an issue id prefix: lowercase letters, digits and single hyphens; undefined when none remain. */
export function idPrefix(name: string): string | undefined {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .slice(0, 32)
      .replace(/^-+|-+$/g, "") || undefined
  );
}

/**
 * The work block's derived `idPrefix`: the origin repository's name, else the main checkout's
 * folder name, so every worktree of one repository mints the same ids. It fills the `work`
 * instance like the detected check commands fill `check`; a set value always wins.
 */
export async function idPrefixObservation(
  root: string,
  stateRoot: string,
  options: ProviderOptions = {},
  signal?: AbortSignal,
): Promise<readonly DetectionObservation[]> {
  const repository = await originRepositoryName(
    root,
    gitOptions(options, stateRoot),
    signal,
  );
  const value = idPrefix(repository ?? basename(stateRoot));
  return value === undefined
    ? []
    : [
        {
          key: "/blocks/work/config/idPrefix",
          value,
          origin: {
            detector: "project.detect",
            note:
              repository === undefined
                ? "the project folder's name"
                : "the origin remote's repository name",
          },
        },
      ];
}

/** Shipped adapter data is derived, so importing delivery persists only block wiring. */
export function agentAdapterObservation(
  instance: string,
): readonly DetectionObservation[] {
  const directory = new URL("agents/", firstPartyTemplates.delivery);
  let schema: JsonSchema;
  try {
    schema = JSON.parse(
      readFileSync(
        new URL("schemas/adapter.json", firstPartyBlocks["forge/agent"]),
        "utf8",
      ),
    ) as JsonSchema;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      refuse("UNAVAILABLE", "The forge/agent block is unavailable.");
    throw error;
  }
  const adapters = readdirSync(directory)
    .filter((name) => name.endsWith(".yaml"))
    .sort()
    .map((name) => {
      const file = new URL(name, directory);
      const decoded = yamlConfigCodec.decode(
        readFileSync(file, "utf8"),
        DEFAULT_PARSE_LIMITS,
      );
      if (!decoded.ok) throw new ForgeFailure(decoded.error);
      const problems = validateWithSchema(schema, decoded.value);
      if (problems.length > 0)
        throw new ForgeFailure(
          inputError(
            "agent adapter",
            problems,
            undefined,
            {},
            [],
            fileURLToPath(file),
          ),
        );
      return decoded.value;
    });
  return [
    {
      key: `/blocks/${instance}/config/adapters`,
      value: adapters,
      origin: {
        detector: "project.detect",
        note: "shipped delivery agent adapters",
      },
    },
  ];
}

export function createAssemblyProviders(
  root: string,
  options: ProviderOptions = {},
  suppliedProcess?: ProcessPort,
): AssemblyProviders {
  const env = hostEnv(options);
  const cloudHome = homeOrDeviceRoot(env);
  const port =
    suppliedProcess ??
    options.processPort ??
    createProcessPort({
      supervision: options.supervision ?? CLEANUP,
    });
  const providers: InternalProviders = {
    processPort: port,
    routingSource(scope) {
      return {
        async read() {
          active(scope);
          if (!scope.effects.includes("files:read"))
            refuse("EFFECT_UNDECLARED", "Routing input requires files:read");
          if (
            !options.deviceRoot ||
            !statSync(options.deviceRoot, {
              throwIfNoEntry: false,
            })?.isDirectory()
          )
            refuse("UNAVAILABLE", "Routing input requires a device directory");
          const { routingSource } = await import("./agent-config/commands.ts");
          active(scope);
          const source = routingSource(root, options.deviceRoot, env);
          active(scope);
          return source;
        },
      };
    },
    deviceFiles(scope) {
      const home = privateLocation(env);
      if (!home)
        refuse("UNAVAILABLE", "Private device files require a home directory");
      let security: ReturnType<typeof privateFileGuard> | undefined;
      const files = createDeviceFiles(
        home,
        process.platform === "win32"
          ? {
              parent(path, childExists) {
                security ??= privateFileGuard(windowsPrivateFiles());
                return security.parent(path, childExists);
              },
              directory(path, created) {
                security ??= privateFileGuard(windowsPrivateFiles());
                security.directory(path, created);
              },
              file(path) {
                security ??= privateFileGuard(windowsPrivateFiles());
                security.file(path);
              },
            }
          : undefined,
        "accounts",
        processStartTime,
      );
      const requireEffect = (effect: string) => {
        active(scope);
        if (!scope.effects.includes(effect))
          refuse("EFFECT_UNDECLARED", `Private device files require ${effect}`);
      };
      return {
        read(name) {
          requireEffect("files:read");
          return files.read(name);
        },
        write(name, text) {
          requireEffect("files:write");
          files.write(name, text);
        },
        remove(name) {
          requireEffect("files:write");
          files.remove(name);
        },
        scanAudit(visit) {
          requireEffect("files:read");
          files.scanAudit!(visit);
        },
        appendAudit(line) {
          requireEffect("files:write");
          files.appendAudit!(line);
        },
        lock() {
          requireEffect("files:write");
          return files.lock();
        },
        pin(path, forbidden) {
          requireEffect("files:read");
          return files.pin(path, forbidden);
        },
        scratch() {
          requireEffect("files:write");
          return files.scratch();
        },
      };
    },
    cloudLogin(scope) {
      const adminClient = (write = false) => {
        active(scope);
        for (const effect of [
          "files:read",
          "external:network",
          ...(write ? ["files:write"] : []),
        ])
          if (!scope.effects.includes(effect))
            refuse(
              "EFFECT_UNDECLARED",
              `Remote administration requires ${effect}`,
            );
        return loadCloudLogin().then(({ createCloudLogin }) => {
          active(scope);
          return createCloudLogin({
            root,
            home: cloudHome,
            deviceRoot: options.deviceRoot ?? root,
            env,
            readTokenFile: (path) => readFileSync(path, "utf8"),
            signal: scope.signal,
            ...options.cloudLogin,
          });
        });
      };
      return {
        login(input) {
          active(scope);
          for (const effect of ["files:write", "external:forge-cloud"])
            if (!scope.effects.includes(effect))
              refuse("EFFECT_UNDECLARED", `Cloud login requires ${effect}`);
          if (options.deviceRoot === undefined)
            refuse("UNAVAILABLE", "Cloud login requires a device folder");
          const { checkout, shared } = projectAuthorityRoots(root);
          if (checkout !== shared)
            refuse(
              "CONTEXT_MISSING",
              "Run forge auth login from the main checkout that owns the shared state.",
            );
          // Loaded here, so only a login pays for the cloud client. The refusals above stay synchronous.
          const deviceRoot = options.deviceRoot;
          return loadCloudLogin().then(({ createCloudLogin }) => {
            // The load takes time, and a cancelled or expired call must not read or write device files.
            active(scope);
            return createCloudLogin({
              root: checkout,
              home: cloudHome,
              deviceRoot,
              env,
              ...(scope.effects.includes("external:process")
                ? { browser: createDesktopLauncher() }
                : {}),
              signal: scope.signal,
              ...options.cloudLogin,
            }).login(input);
          });
        },
        logout(input) {
          active(scope);
          if (!scope.effects.includes("files:write"))
            refuse("EFFECT_UNDECLARED", "Cloud logout requires files:write");
          if (options.deviceRoot === undefined)
            refuse("UNAVAILABLE", "Cloud logout requires a device folder");
          const deviceRoot = options.deviceRoot;
          return loadCloudLogin().then(({ createCloudLogin }) => {
            active(scope);
            return createCloudLogin({
              root: projectManifestRoot(root),
              home: cloudHome,
              deviceRoot,
              env,
              signal: scope.signal,
              ...options.cloudLogin,
            }).logout(input);
          });
        },
        remoteConnect(input) {
          active(scope);
          for (const effect of [
            "files:write",
            "external:process",
            "external:network",
          ])
            if (!scope.effects.includes(effect))
              refuse("EFFECT_UNDECLARED", `Remote connect requires ${effect}`);
          if (options.deviceRoot === undefined)
            refuse("UNAVAILABLE", "Remote connect requires a device folder");
          const { checkout, shared } = projectAuthorityRoots(root);
          if (checkout !== shared)
            refuse(
              "CONTEXT_MISSING",
              "Run forge remote connect from the main checkout that owns the shared state.",
            );
          const deviceRoot = options.deviceRoot;
          return loadCloudLogin().then(({ createCloudLogin }) => {
            active(scope);
            return createCloudLogin({
              root: checkout,
              home: cloudHome,
              deviceRoot,
              env,
              process: port,
              handoff: createProcessHandoff(),
              readTokenFile: (path) => readFileSync(path, "utf8"),
              signal: scope.signal,
              ...options.cloudLogin,
            }).remoteConnect(input);
          });
        },
        remoteAdmin(route, input) {
          return adminClient(route === "devices" || route === "dump").then(
            (client) => client.remoteAdmin(route, input),
          );
        },
        remoteHold(input) {
          return adminClient().then((client) => client.remoteHold(input));
        },
        remoteMigrate(input) {
          active(scope);
          for (const effect of [
            "files:write",
            "external:process",
            "external:network",
          ])
            if (!scope.effects.includes(effect))
              refuse("EFFECT_UNDECLARED", `Remote migrate requires ${effect}`);
          if (options.deviceRoot === undefined)
            refuse("UNAVAILABLE", "Remote migrate requires a device folder");
          const { checkout, shared } = projectAuthorityRoots(root);
          if (checkout !== shared)
            refuse(
              "CONTEXT_MISSING",
              "Run forge remote migrate from the main checkout that owns the shared state.",
            );
          const deviceRoot = options.deviceRoot;
          return loadCloudLogin().then(({ createCloudLogin }) => {
            active(scope);
            return createCloudLogin({
              root: checkout,
              home: cloudHome,
              deviceRoot,
              env,
              process: port,
              handoff: createProcessHandoff(),
              readTokenFile: (path) => readFileSync(path, "utf8"),
              signal: scope.signal,
              ...options.cloudLogin,
            }).remoteMigrate(input);
          });
        },
        remoteEdits(input) {
          if (!options.deviceRoot)
            refuse("UNAVAILABLE", "Offline edits require a device folder");
          return adminClient(true).then((client) => client.remoteEdits(input));
        },
        remoteStatus(input) {
          active(scope);
          if (options.deviceRoot === undefined)
            refuse("UNAVAILABLE", "Remote status requires a device folder");
          const deviceRoot = options.deviceRoot;
          return loadCloudLogin().then(({ createCloudLogin }) => {
            active(scope);
            return createCloudLogin({
              root: projectManifestRoot(root),
              home: cloudHome,
              deviceRoot,
              env,
              signal: scope.signal,
              ...options.cloudLogin,
            }).remoteStatus(input);
          });
        },
        remoteDisconnect(input) {
          active(scope);
          if (!scope.effects.includes("files:write"))
            refuse(
              "EFFECT_UNDECLARED",
              "Remote disconnect requires files:write",
            );
          if (options.deviceRoot === undefined)
            refuse("UNAVAILABLE", "Remote disconnect requires a device folder");
          const deviceRoot = options.deviceRoot;
          return loadCloudLogin().then(({ createCloudLogin }) => {
            active(scope);
            return createCloudLogin({
              root: projectManifestRoot(root),
              home: cloudHome,
              deviceRoot,
              env,
              signal: scope.signal,
              ...options.cloudLogin,
            }).remoteDisconnect(input);
          });
        },
      };
    },
    runnerOutput(scope: ServiceScope): RunnerOutputPort {
      const output = createRunnerOutput();
      return {
        parse(stdout, stderr, format) {
          active(scope);
          return output.parse(stdout, stderr, format);
        },
        recognize(format) {
          active(scope);
          return output.recognize(format);
        },
      };
    },
    process(scope: ServiceScope): ProcessService {
      return createProcessService(port, scope, root, options.supervision);
    },
    environment(scope: ServiceScope): EnvironmentService {
      return {
        inherit() {
          active(scope);
          if (!scope.effects.includes("environment:read"))
            refuse(
              "EFFECT_UNDECLARED",
              "Inheriting the caller environment requires environment:read",
            );
          return env;
        },
        get nodeExecutable() {
          active(scope);
          return hostNodeExecutable(env);
        },
        isAbsolute(path: string) {
          active(scope);
          return isAbsolute(path);
        },
        get packageRoot(): string {
          active(scope);
          return realpathSync(
            fileURLToPath(new URL("../../", firstPartyTemplates.delivery)),
          );
        },
        get platform(): NodeJS.Platform {
          active(scope);
          return process.platform;
        },
        async load() {
          active(scope);
          if (!scope.effects.includes("environment:read"))
            refuse(
              "EFFECT_UNDECLARED",
              "Measuring machine load requires environment:read",
            );
          // CPU time from os.cpus(), because os.loadavg returns zeros on Windows.
          const times = () =>
            cpus().reduce(
              (sum, cpu) => {
                const all = Object.values(cpu.times).reduce((a, b) => a + b, 0);
                return { idle: sum.idle + cpu.times.idle, all: sum.all + all };
              },
              { idle: 0, all: 0 },
            );
          const before = times();
          await new Promise<void>((done) => {
            const finish = () => {
              clearTimeout(timer);
              scope.signal.removeEventListener("abort", finish);
              done();
            };
            const timer = setTimeout(finish, 1000);
            scope.signal.addEventListener("abort", finish, { once: true });
          });
          active(scope);
          const after = times();
          const total = after.all - before.all;
          const free = freemem();
          // A sample that cannot be measured is an error, never an idle machine.
          if (before.all <= 0 || total <= 0 || !Number.isFinite(free))
            refuse("UNAVAILABLE", "Machine load could not be measured");
          const busy = Math.round(
            (100 * (total - (after.idle - before.idle))) / total,
          );
          if (!Number.isFinite(busy) || busy < 0 || busy > 100)
            refuse("UNAVAILABLE", "Machine load could not be measured");
          return {
            freeMemoryMb: Math.floor(free / 1_048_576),
            cpuBusyPercent: busy,
          };
        },
        select(names: readonly string[]): Readonly<Record<string, string>> {
          const requested: readonly string[] = names;
          active(scope);
          if (!scope.effects.includes("environment:read"))
            refuse(
              "EFFECT_UNDECLARED",
              "Selecting environment variables requires environment:read",
            );
          if (
            !Array.isArray(names) ||
            names.length > 1024 ||
            names.some(
              (name) =>
                typeof name !== "string" ||
                !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ||
                name.length > 256,
            )
          )
            refuse(
              "INPUT_INVALID",
              "Select up to 1024 explicit environment variable names",
            );
          const windows = process.platform === "win32";
          const selected: Record<string, string> = {};
          const seen = new Set<string>();
          for (const name of requested) {
            const upper = name.toUpperCase();
            if (windows && seen.has(upper)) continue;
            const key = windows
              ? Object.keys(env).find(
                  (candidate) => candidate.toUpperCase() === upper,
                )
              : name;
            if (key !== undefined && Object.hasOwn(env, key)) {
              if (windows) seen.add(upper);
              Object.defineProperty(selected, name, {
                value: env[key]!,
                enumerable: true,
                writable: true,
                configurable: true,
              });
            }
          }
          return selected;
        },
      };
    },
    crypto(scope: ServiceScope): CryptoService {
      return {
        sha256(text: string): string {
          active(scope);
          if (typeof text !== "string" || Buffer.byteLength(text) > 1048576)
            refuse(
              "LIMIT_EXCEEDED",
              "Hash input exceeds the 1 MiB safety ceiling",
            );
          return createHash("sha256").update(text, "utf8").digest("hex");
        },
        randomUUID(): string {
          active(scope);
          return randomUUID();
        },
      };
    },
    async openFiles(
      scope: ServiceScope,
      discoveryOnly?: Parameters<AssemblyProviders["openFiles"]>[1],
      onCleanupFailure?: (error: AggregateError) => void,
    ): Promise<OwnedHandle<FilesService>> {
      // A block can declare the slot for other operations. Do not discover Git when this
      // operation declared no file access; every attempted use still fails closed.
      if (
        !scope.effects.some(
          (effect) => effect === "files:read" || effect === "files:write",
        )
      ) {
        const denied = (): never =>
          refuse(
            "EFFECT_UNDECLARED",
            "Clone file access requires files:read or files:write",
          );
        return {
          ownership: "owned",
          value: {
            root,
            get roots() {
              return denied();
            },
            read: denied,
            write: denied,
            remove: denied,
            inspect: denied,
            canonicalDirectory: denied,
            lane: denied,
            laneDiscard: denied,
            laneSweep: denied,
            list: denied,
            lock: denied,
            snapshot: denied,
          },
          close: () => Promise.resolve(),
        };
      }
      if (scope.processContainment === "strict") {
        const capability = await port.containment?.();
        if (!capability?.available)
          refuse(
            "CONTAINMENT_UNAVAILABLE",
            "Strict containment is unavailable for clone-file Git reads",
          );
      }
      const controller = new AbortController();
      const signal = AbortSignal.any([scope.signal, controller.signal]);
      const pending = new Set<Promise<ProcessResult>>();
      const cleanupErrors: unknown[] = [];
      let fileLease: OwnedHandle<FilesService> | undefined;
      let discoveryStarted = false;
      const executor: ProcessPort = {
        ...port,
        run(executable, args, options) {
          if (discoveryOnly) {
            if (
              discoveryStarted ||
              executable.path !== discoveryOnly.executable.path ||
              !discoveryOnly.unchanged()
            )
              refuse("UNAVAILABLE", "Advisory Git discovery is unavailable");
            discoveryStarted = true;
          }
          const result = port.run(executable, args, {
            ...options,
            signal,
            containment: scope.processContainment,
          });
          pending.add(result);
          void result.then(
            () => pending.delete(result),
            (error: unknown) => {
              pending.delete(result);
              if (
                error !== null &&
                typeof error === "object" &&
                "code" in error &&
                error.code === "TREE_KILL_FAILED"
              )
                cleanupErrors.push(error);
            },
          );
          return result;
        },
      };
      const close = async (): Promise<void> => {
        controller.abort();
        await Promise.allSettled([...pending]);
        try {
          await fileLease?.close();
        } catch (error) {
          cleanupErrors.push(error);
        }
        if (cleanupErrors.length) {
          const error = new AggregateError(
            cleanupErrors,
            "Clone-file process cleanup failed",
          );
          onCleanupFailure?.(error);
          throw error;
        }
      };
      try {
        fileLease = await providers.files(
          {
            ...scope,
            signal,
            get deadline() {
              return scope.deadline;
            },
          },
          executor,
        );
        return { ownership: "owned", value: fileLease.value, close };
      } catch (error) {
        await close();
        throw error;
      }
    },
    async files(
      scope: ServiceScope,
      executor: ProcessPort,
    ): Promise<OwnedHandle<FilesService>> {
      active(scope);
      // Git, not caller input or a .git text file, resolves linked-worktree roots.
      const scrubbed: Record<string, string> = Object.fromEntries(
        Object.entries(env).filter(([key]) =>
          DISCOVERY_ENV.has(key.toUpperCase()),
        ),
      );
      const pin = gitCapability(
        executor,
        scrubbed,
        createGitScope(projectManifestRoot(root), root),
      );
      const git = pin.executable();
      if (git.kind !== "resolved")
        refuse("UNAVAILABLE", `Clone files require Git on PATH: ${git.reason}`);
      const discoveryKey =
        Object.keys(scrubbed).find((key) => key.toUpperCase() === "PATH") ??
        "PATH";
      // Git runs with its own directory as PATH, never the caller's.
      const discoveryEnv: Record<string, string> = {
        ...scrubbed,
        [discoveryKey]: dirname(git.path),
        GIT_OPTIONAL_LOCKS: "0",
        GIT_TERMINAL_PROMPT: "0",
      };
      const result = await executor.run(
        git,
        [
          "-C",
          root,
          "rev-parse",
          "--path-format=absolute",
          "--absolute-git-dir",
          "--git-common-dir",
        ],
        {
          cwd: root,
          env: discoveryEnv,
          signal: scope.signal,
          timeoutMs: Math.max(1, Math.floor(timeLeft(scope))),
          maxOutputBytes: 16384,
        },
      );
      if (result.exitCode !== 0 || result.timedOut || result.truncated)
        refuse(
          "UNAVAILABLE",
          "Clone files require an accessible local Git repository",
        );
      const paths = result.stdout.trim().split(/\r?\n/);
      if (paths.length !== 2 || !paths[0] || !paths[1])
        refuse("UNAVAILABLE", "Git did not return clone directories");
      active(scope);
      const fileOptions = {
        processStartTime,
        projectRoot: realpathSync.native(root),
        gitDirectory: realpathSync.native(paths[0]),
        commonDirectory: realpathSync.native(paths[1]),
        read: scope.effects.includes("files:read"),
        write: scope.effects.includes("files:write"),
        signal: scope.signal,
        get deadline() {
          return scope.deadline;
        },
        ...(scope.deadlineNow && { deadlineNow: scope.deadlineNow }),
        ...(options.maxFileBytes === undefined
          ? {}
          : { maxBytes: options.maxFileBytes }),
      };
      const { createCloneFilesLease, digestCloneFiles, trackedFileIdentities } =
        await loadCloneFiles();
      const lease = createCloneFilesLease(fileOptions);
      const value: FilesService = {
        ...lease.service,
        async snapshot(input: FileSnapshotInput) {
          active(scope);
          if (!scope.effects.includes("files:read"))
            refuse("EFFECT_UNDECLARED", "File snapshots require files:read");
          const timeoutMs = input.timeoutMs;
          if (
            !Number.isSafeInteger(timeoutMs) ||
            timeoutMs < 1 ||
            !Number.isSafeInteger(input.maxOutputBytes) ||
            input.maxOutputBytes < 1 ||
            input.maxOutputBytes > 1048576
          )
            refuse(
              "INPUT_INVALID",
              "Declare a positive snapshot timeout and output budget up to 1 MiB",
            );
          const now = scope.deadlineNow ?? Date.now;
          const deadline = Math.min(
            scope.deadline,
            now() + Math.min(timeoutMs, SNAPSHOT_TIMEOUT_MS),
          );
          const cleanupMs = processCleanupBudgetMs(options.supervision);
          const snapshotActive = (): void => {
            active(scope);
            if (now() >= deadline)
              refuse("INVOCATION_TIMEOUT", "Snapshot deadline exceeded");
          };
          const readGit = async (
            args = ["rev-parse", "--verify", "HEAD"],
          ): Promise<string> => {
            const isHead = args[0] === "rev-parse";
            snapshotActive();
            const remaining = Math.floor(deadline - now() - cleanupMs);
            if (remaining < 1)
              refuse(
                "INVOCATION_TIMEOUT",
                "Snapshot has no time left for Git and cleanup",
              );
            const checked = pin.executable();
            if (checked.kind !== "resolved")
              refuse("UNAVAILABLE", checked.reason);
            const result = await executor.run(checked, ["-C", root, ...args], {
              cwd: root,
              env: discoveryEnv,
              signal: scope.signal,
              timeoutMs: remaining,
              maxOutputBytes: isHead
                ? input.maxOutputBytes
                : args[0] === "ls-files"
                  ? 33554432
                  : 65536,
            });
            if (
              !isHead &&
              (result.timedOut ||
                result.truncated ||
                result.exitCode !== 0 ||
                result.signal !== null)
            )
              refuse(
                result.timedOut ? "INVOCATION_TIMEOUT" : "INPUT_CONFLICT",
                `Snapshot Git ${args[0]} ${
                  result.truncated
                    ? "output was truncated; the tree is too large or too dirty to verify"
                    : result.timedOut
                      ? "timed out; retry the tracked-tree query"
                      : "failed; repair the tracked-tree query and retry"
                }`,
              );
            if (result.timedOut)
              refuse("INVOCATION_TIMEOUT", "Snapshot head lookup timed out");
            snapshotActive();
            if (
              result.exitCode !== 0 ||
              result.truncated ||
              result.signal !== null ||
              (isHead &&
                !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(result.stdout.trim()))
            )
              refuse(
                "INPUT_CONFLICT",
                'Snapshot requires an exact Git HEAD. If this repository has no first commit, create it with: git add -A && git commit -m "initial commit". Otherwise repair HEAD and retry.',
              );
            return isHead ? result.stdout.trim() : result.stdout;
          };
          const before = await readGit();
          const tracked = input.tracked
            ? (await readGit(["ls-files", "-v", "-z"]))
                .split("\0")
                .filter(Boolean)
            : undefined;
          if (tracked?.some((entry) => /^[a-zS]/.test(entry)))
            refuse(
              "INPUT_CONFLICT",
              "Clear assume-unchanged or skip-worktree flags before checking committed inputs",
            );
          const trackedFiles =
            tracked &&
            trackedFileIdentities(
              { ...fileOptions, deadline },
              tracked.map((entry) => entry.slice(2)),
            );
          const dirtyPaths = input.tracked
            ? (
                await readGit([
                  "diff",
                  "--no-ext-diff",
                  "--no-textconv",
                  "--name-only",
                  "-z",
                  before,
                  "--",
                ])
              )
                .split("\0")
                .filter(Boolean)
                .sort()
            : undefined;
          const filesDigest = digestCloneFiles(
            { ...fileOptions, deadline },
            input.paths,
            input.maxBytes,
          );
          const after = await readGit();
          snapshotActive();
          if (before !== after)
            refuse("INPUT_CONFLICT", "Git HEAD changed during snapshot");
          return {
            head: after,
            filesDigest,
            ...(dirtyPaths && { dirtyPaths }),
            ...(trackedFiles && { trackedFiles }),
          };
        },
      };
      return {
        ownership: "owned",
        value,
        close: () => {
          lease.close();
          return Promise.resolve();
        },
      };
    },
  };
  return providers;
}
