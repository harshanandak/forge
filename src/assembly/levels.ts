import { basename, isAbsolute, join, relative } from "node:path";
import {
  writePrivateTextAtomic,
  writePrivateTextIfAbsent,
} from "../adapters/fs/durable-io.ts";
import { realpathSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import type { StateOwner } from "../core/state/index.ts";
import { ForgeFailure } from "../contract/failure.ts";
import type {
  Actor,
  BoundContext,
  Caller,
  Warning,
} from "../generated/types.ts";
import type {
  AsyncStoreLevels,
  ExtendedStateClient,
  ProjectStoreOptions,
} from "../ports/state.ts";
export type { ProjectStoreOptions } from "../ports/state.ts";
import type { OwnedHandle } from "../ports/lifetime.ts";
import { refuse } from "../core/trust/index.ts";
import { createStateClient } from "./state-client.ts";
import { createLocalAsyncStateClient } from "./async-state-client.ts";
import { LocalState, StateUnavailable } from "./state.ts";
import { nodeConfigFiles } from "../adapters/fs/index.ts";
import { PROJECT_ID_PATTERN, readProjectManifest } from "./project-manifest.ts";

/** The project's own identity record, in its project store. */
const IDENTITY_NAMESPACE = "forge/core-project";
const IDENTITY_KEY = "identity";
/** The device's list of projects it has written for, in the device store. */
const REGISTRY_NAMESPACE = "forge/core-projects";
const REGISTRY_PREFIX = "project/";
const REGISTRY_END = "project/\u{10FFFF}";
const REGISTRY_PAGE = 1000;
const MAX_PEERS = 8;

function unreachableStore(error: unknown) {
  if (error instanceof StateUnavailable) return true;
  if (!(error instanceof Error)) return false;
  const { code, errcode } = error as { code?: string; errcode?: number };
  return (
    /^(EACCES|EPERM|ENOENT|EIO|SQLITE_(BUSY|LOCKED|NOTADB|CORRUPT|IOERR|CANTOPEN|READONLY)(_[A-Z]+)?)$/.test(
      code ?? "",
    ) ||
    (code === "ERR_SQLITE_ERROR" &&
      typeof errcode === "number" &&
      [5, 6, 8, 10, 11, 14, 26].includes(errcode & 255))
  );
}
export const projectRulesFile = (root: string, id: string): string =>
  join(root, "memory-rules-" + id);

const PROJECT_ID = /^[0-9a-f]{16}$/;

export interface ProjectIdentity {
  readonly id: string;
  readonly name: string;
}
export interface ProjectStore {
  /** The store's own id and label. The id keys note ids and the device registry. */
  readonly identity: ProjectIdentity;
  /**
   * The project's shared id: the manifest id this store recorded, else the manifest's, else the
   * store's own id as before.
   */
  readonly projectId: string;
  readonly state: ExtendedStateClient;
}
export type PeerLookup =
  | {
      readonly status: "found";
      readonly identity: ProjectIdentity;
      readonly state: ExtendedStateClient;
    }
  | { readonly status: "not_found"; readonly ref: string }
  | { readonly status: "unavailable"; readonly identity: ProjectIdentity }
  | {
      readonly status: "ambiguous";
      readonly ref: string;
      readonly candidates: readonly ProjectIdentity[];
    };

/**
 * The forge.project-state@1 capability: this host's project store and, read-only, other projects
 * on the device. A block gets it by declaring the slot. The project is the one the host was
 * assembled for, never one named in a request, so an operation's declared context alone decides
 * what it may read. The project store opens only when asked; other projects open read-only, by the
 * stable id or the name the device registered them under, and never by a path.
 */
export const PROJECT_STATE = "forge.project-state@1.0.0";
export interface StoreLevels {
  /** The caller the transport authenticated for this invocation; never a caller-supplied field. */
  readonly caller: Caller;
  /** True when this host serves a project. Nothing is opened to answer it. */
  readonly inProject: boolean;
  readonly projectKey?: string | undefined;
  /** The device alias or normalized folder scope, without opening or creating a store. */
  readonly defaultScope?: string | undefined;
  /** Host warnings already known when the operation reads its memory packet. */
  readonly warnings?: readonly Warning[];
  /**
   * The host's project store. A writing operation mints the project's identity on first use and
   * records the project on the device; a reading one never creates a store and gets undefined when
   * the project has no identity yet.
   */
  project(options?: ProjectStoreOptions): Promise<ProjectStore | undefined>;
  projects(): Promise<(ProjectIdentity & { current: boolean })[]>;
  /** Another project on this device, read-only. */
  peer(ref: string, probe?: boolean, idOnly?: boolean): Promise<PeerLookup>;
}

export const ASYNC_PROJECT_STATE = "forge.project-state@2.0.0";

/** Keep identity/registry policy and store acquisition in the original levels implementation. */
export function createAsyncLevels(levels: StoreLevels): AsyncStoreLevels {
  return Object.freeze({
    caller: levels.caller,
    inProject: levels.inProject,
    get projectKey() {
      return levels.projectKey;
    },
    get defaultScope() {
      return levels.defaultScope;
    },
    ...(levels.warnings === undefined ? {} : { warnings: levels.warnings }),
    async project(options?: ProjectStoreOptions) {
      const project = await levels.project(options);
      return project === undefined
        ? undefined
        : {
            ...project,
            state: createLocalAsyncStateClient(project.state),
          };
    },
    async peer(ref: string) {
      const peer = await levels.peer(ref);
      return peer.status === "found"
        ? {
            ...peer,
            state: createLocalAsyncStateClient(peer.state),
          }
        : peer;
    },
  });
}

function conflict(error: unknown): boolean {
  return (
    error instanceof ForgeFailure && error.error.code === "REVISION_CONFLICT"
  );
}
/** Folder names become labels: plain characters only, so a label can never carry markup. */
export function projectName(root: string): string {
  return (
    basename(root)
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^[-.]+|-+$/g, "")
      .slice(0, 64) || "project"
  );
}
/** The store id an identity record carries, if any. */
function storeIdOf(record: unknown): string | undefined {
  const value = record as { id?: unknown } | undefined;
  return typeof value?.id === "string" && PROJECT_ID.test(value.id)
    ? value.id
    : undefined;
}
function identityOf(owner: StateOwner | undefined): string | undefined {
  return storeIdOf(owner?.get(IDENTITY_NAMESPACE, IDENTITY_KEY)?.value);
}
const MAX_RECORD_ATTEMPTS = 8;
/** The manifest id an identity record accepted, recorded beside its own id. */
function recordedProjectId(record: unknown): string | undefined {
  const value = record as { projectId?: unknown } | undefined;
  return typeof value?.projectId === "string" &&
    PROJECT_ID_PATTERN.test(value.projectId)
    ? value.projectId
    : undefined;
}
function projectIdConflict(recorded: string, manifest: string): ForgeFailure {
  return new ForgeFailure({
    code: "PROJECT_ID_CONFLICT",
    message: `This store belongs to project ${recorded}, but .forge/project.json says ${manifest}. Writes that depend on project identity are refused.`,
    retry: "never",
    repair:
      "Restore the manifest, or ask the owner to adopt or migrate the store; Forge never switches a project id silently.",
  });
}
export function verifyProjectOwner(owner: StateOwner, root: string): void {
  const identity = owner.get(IDENTITY_NAMESPACE, IDENTITY_KEY)?.value;
  const manifest = readProjectManifest(root);
  const recorded = recordedProjectId(identity);
  if (manifest && recorded && manifest.id !== recorded)
    throw projectIdConflict(recorded, manifest.id);
  if (identity !== undefined && !storeIdOf(identity))
    refuse("UNAVAILABLE", "Forge store identity is invalid");
}
function registered(
  value: unknown,
): { name: string; root: string } | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { name, root } = value as { name?: unknown; root?: unknown };
  return typeof name === "string" &&
    typeof root === "string" &&
    isAbsolute(root) &&
    !root.includes("\0")
    ? { name, root }
    : undefined;
}

/** The existing device registry survives a lost project store; config alone proves nothing. */
function canonicalRoot(root: string): string {
  try {
    return realpathSync.native(root);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    return root;
  }
}

/** Saved roots are canonical observations, never paths to resolve again. */
function registrationsAt(
  device: StateOwner | undefined,
  root: string,
): Set<string> {
  const ids = new Set<string>();
  root = canonicalRoot(root);
  let from = REGISTRY_PREFIX;
  while (device) {
    const page = device.listRange(REGISTRY_NAMESPACE, {
      from,
      to: REGISTRY_END,
      limit: REGISTRY_PAGE,
    });
    for (const record of page) {
      const entry = registered(record.value);
      if (entry && relative(entry.root, root) === "")
        ids.add(record.key.slice(REGISTRY_PREFIX.length));
    }
    if (page.length < REGISTRY_PAGE) break;
    from = `${page.at(-1)!.key}\0`;
  }
  return ids;
}

export async function registeredStoreCheck(
  device: LocalState,
  root: string,
  signal?: AbortSignal,
): Promise<(owner: StateOwner) => void> {
  const lease = await device.acquire(true, signal);
  try {
    const ids = new Set<string>();
    const where = canonicalRoot(root);
    lease.value?.scanReadableValues(
      REGISTRY_NAMESPACE,
      REGISTRY_PREFIX,
      REGISTRY_END,
      (key, value) => {
        const entry = registered(value);
        if (entry && relative(entry.root, where) === "")
          ids.add(key.slice(REGISTRY_PREFIX.length));
      },
    );
    return (owner) => {
      if (ids.size && !ids.has(identityOf(owner) ?? ""))
        throw new ForgeFailure({
          code: "PROJECT_ID_CONFLICT",
          message:
            "The project store has moved or been replaced. Its identity differs from the store registered here.",
          retry: "never",
          repair:
            "Restore the registered store from backup. For an intentional replacement, move the project to an unregistered folder and run forge issue list there.",
        });
    };
  } finally {
    await lease.close();
  }
}

export async function requireRegisteredStore(
  deviceState: LocalState,
  root: string,
  remedy?: (path: string) => string | undefined,
  signal?: AbortSignal,
): Promise<void> {
  const lease = await deviceState.acquire(false, signal);
  try {
    if (registrationsAt(lease.value, root).size)
      refuse(
        "UNAVAILABLE",
        remedy?.(join(root, ".forge", "state.sqlite")) ??
          `Missing Forge store at ${join(root, ".forge", "state.sqlite")}. Fix: restore it from a backup, or run forge store reinit to start a new empty store.`,
      );
  } finally {
    await lease.close();
  }
}

export function openLevels(options: {
  readonly root: string;
  /** Where the committed project manifest lives: the checkout root; `root` when left out. */
  readonly manifestRoot?: string;
  /** The folder holding the project store; registered so every git worktree records one place. */
  readonly stateRoot: string;
  /** The shared checkout label for device memory when no project is served. */
  readonly scopeRoot?: string;
  readonly deviceRoot?: string;
  readonly projectState: LocalState;
  readonly deviceState: LocalState;
  readonly namespace: string;
  readonly actor: Actor;
  /** Whether the host serves a project: a host signal, never assumed. */
  readonly servesProject: boolean;
  /** The invocation's authenticated caller, from the runtime-validated request. */
  readonly caller: Caller;
  /** The operation declared its record write effect; its stores open writable. */
  readonly write: boolean;
  readonly signal?: AbortSignal | undefined;
  readonly checking?: () => void;
  readonly verifyOwner?: (owner: StateOwner | undefined) => void;
  readonly onCommitted?: () => void;
  readonly requestId: string;
  readonly retryInput?: unknown;
  readonly warnings?: readonly Warning[];
  /** Only the explicit recovery invocation replaces registrations for this root. */
  readonly replaceRegistration?: boolean;
  readonly deferRegistration?: (publish: () => void) => void;
  readonly beforeRegistration?: () => void;
  readonly captureRules?: (owner: StateOwner | undefined, id: string) => void;
  readonly registrationStatus?: (known: boolean) => void;
  readonly onStorePath?: (storeKey: string, dbPath: string) => void;
}): { readonly levels: StoreLevels; close(): Promise<void> } {
  const { root, actor, namespace, requestId, signal } = options;
  const handles: OwnedHandle<unknown>[] = [];
  const peers: LocalState[] = [];
  let own: Promise<ProjectStore | undefined> | undefined;
  let device: Promise<StateOwner | undefined> | undefined;
  const acquire = (state: LocalState) => state.acquire(options.write, signal);
  /** The device store, opened once and only when a registration or a lookup needs it. */
  const deviceOwner = (): Promise<StateOwner | undefined> =>
    (device ??= acquire(options.deviceState).then((lease) => {
      handles.push(lease);
      return lease.value;
    }));
  const context = (projectRoot: string): BoundContext => ({
    variant: "project",
    actor,
    project: { id: projectRoot, root: projectRoot },
  });

  function mint(owner: StateOwner): string {
    for (;;) {
      // One snapshot per attempt: the id check and the write's revision come from the same read.
      const current = owner.get(IDENTITY_NAMESPACE, IDENTITY_KEY);
      const existing = storeIdOf(current?.value);
      if (existing) return existing;
      signal?.throwIfAborted();
      try {
        owner.put(
          IDENTITY_NAMESPACE,
          IDENTITY_KEY,
          { id: randomBytes(8).toString("hex") },
          actor,
          { expectRevision: current?.revision ?? 0 },
        );
      } catch (error) {
        if (!conflict(error)) throw error;
      }
    }
  }
  /**
   * Record the manifest id beside the store id. Each attempt reads one identity snapshot, checks
   * its project id against the manifest and writes against that same snapshot's revision, so a
   * different id recorded in between is a refusal and a revision conflict retries.
   */
  function recordProjectId(owner: StateOwner, projectId: string): void {
    for (let attempt = 0; attempt < MAX_RECORD_ATTEMPTS; attempt++) {
      const snapshot = owner.get(IDENTITY_NAMESPACE, IDENTITY_KEY);
      const winner = recordedProjectId(snapshot?.value);
      if (winner === projectId) return;
      if (winner !== undefined) throw projectIdConflict(winner, projectId);
      signal?.throwIfAborted();
      try {
        owner.put(
          IDENTITY_NAMESPACE,
          IDENTITY_KEY,
          { ...(snapshot?.value as object), projectId },
          actor,
          { expectRevision: snapshot?.revision ?? 0 },
        );
        return;
      } catch (error) {
        if (!conflict(error)) throw error;
      }
    }
    throw new ForgeFailure({
      code: "REVISION_CONFLICT",
      message: "The project identity kept changing while recording its id",
      retry: "safe",
    });
  }
  /** Record where the project lives, skipping the write when nothing changed. */
  async function register(id: string, name: string): Promise<void> {
    options.beforeRegistration?.();
    const device = await deviceOwner();
    if (!device)
      refuse("PROVIDER_MISSING", "The device store is not open for writing");
    const key = `${REGISTRY_PREFIX}${id}`;
    const current = device.get(REGISTRY_NAMESPACE, key);
    const known = registered(current?.value);
    const where = canonicalRoot(options.stateRoot);
    if (known?.name === name && relative(known.root, where) === "") return;
    signal?.throwIfAborted();
    options.beforeRegistration?.();
    const directory = options.deviceState.storeDirectory;
    if (
      directory !== undefined &&
      (!known || relative(known.root, where) !== "")
    ) {
      const file = projectRulesFile(directory, id);
      try {
        if (known) writePrivateTextAtomic(file, "{}");
        else writePrivateTextIfAbsent(file, "{}");
      } catch {
        refuse(
          "UNAVAILABLE",
          "Cannot register this project because Forge could not save its memory rule baseline. Check device folder permissions and free space, then retry.",
        );
      }
    }
    const publish = () => {
      try {
        device.put(REGISTRY_NAMESPACE, key, { name, root: where }, actor, {
          expectRevision: current?.revision ?? 0,
        });
      } catch (error) {
        if (!conflict(error)) throw error;
        const winner = registered(device.get(REGISTRY_NAMESPACE, key)?.value);
        if (winner?.name !== name || relative(winner.root, where) !== "")
          throw error;
      }
    };
    if (options.deferRegistration)
      return options.deferRegistration(() => {
        options.beforeRegistration?.();
        publish();
      });
    publish();
    if (options.replaceRegistration) {
      let from = REGISTRY_PREFIX;
      for (;;) {
        const page = device.listRange(REGISTRY_NAMESPACE, {
          from,
          to: REGISTRY_END,
          limit: REGISTRY_PAGE,
        });
        for (const record of page) {
          const entry = registered(record.value);
          if (
            record.key !== key &&
            entry &&
            relative(entry.root, where) === ""
          ) {
            signal?.throwIfAborted();
            device.delete(REGISTRY_NAMESPACE, record.key, actor, {
              expectRevision: record.revision,
            });
          }
        }
        if (page.length < REGISTRY_PAGE) break;
        from = `${page.at(-1)!.key}\0`;
      }
    }
  }
  async function openExistingOwn(): Promise<ProjectStore | undefined> {
    const reader = await options.projectState.acquire(false, signal);
    const exists = reader.value !== undefined;
    await reader.close();
    if (!exists) return undefined;
    const lease = await acquire(options.projectState);
    try {
      options.verifyOwner?.(lease.value);
      if (!identityOf(lease.value)) return undefined;
      return await (own ??= openOwn());
    } finally {
      await lease.close();
    }
  }
  async function openOwn(): Promise<ProjectStore | undefined> {
    options.checking?.();
    const lease = await acquire(options.projectState);
    handles.push(lease);
    const owner = lease.value;
    options.verifyOwner?.(owner);
    const name = projectName(options.stateRoot);
    let id = identityOf(owner);
    // A reader looks at the manifest only for a store that already has an identity.
    const manifest =
      owner && (options.write || id)
        ? readProjectManifest(options.manifestRoot ?? options.root)
        : undefined;
    const recorded = recordedProjectId(
      owner?.get(IDENTITY_NAMESPACE, IDENTITY_KEY)?.value,
    );
    if (
      (options.write || options.checking !== undefined) &&
      owner &&
      manifest &&
      recorded &&
      recorded !== manifest.id
    )
      throw projectIdConflict(recorded, manifest.id);
    if (options.write && owner) id ??= mint(owner);
    if (!id) return undefined;
    if (options.registrationStatus && (options.write || options.captureRules)) {
      const device = await deviceOwner();
      const known = registered(
        device?.get(REGISTRY_NAMESPACE, REGISTRY_PREFIX + id)?.value,
      );
      options.registrationStatus(
        !!known &&
          relative(known.root, canonicalRoot(options.stateRoot)) === "",
      );
    }
    if (options.write && owner) {
      await register(id, name);
      if (manifest && !recorded) recordProjectId(owner, manifest.id);
    }
    options.captureRules?.(owner, id);
    options.onStorePath?.(
      `project/${id}`,
      join(options.stateRoot, ".forge", "state.sqlite"),
    );
    return {
      identity: { id, name },
      projectId: recorded ?? manifest?.id ?? id,
      state: createStateClient({
        owner,
        namespace,
        context: context(root),
        write: options.write,
        requestId,
        ...("retryInput" in options && { retryInput: options.retryInput }),
        ...(options.write && options.onCommitted
          ? { onCommitted: options.onCommitted }
          : {}),
      }),
    };
  }
  async function lookup(
    ref: string,
    idOnly: boolean,
  ): Promise<
    | PeerLookup
    | { status: "registered"; identity: ProjectIdentity; root: string }
  > {
    const device = await deviceOwner();
    const matches: { id: string; name: string; root: string }[] = [];
    const byId = PROJECT_ID.test(ref);
    let from = REGISTRY_PREFIX;
    while (device) {
      const page = device.listRange(REGISTRY_NAMESPACE, {
        from,
        to: REGISTRY_END,
        limit: REGISTRY_PAGE,
      });
      for (const record of page) {
        const entry = registered(record.value);
        const id = record.key.slice(REGISTRY_PREFIX.length);
        if (entry && ((!idOnly && entry.name === ref) || (byId && id === ref)))
          matches.push({ id, ...entry });
      }
      if (page.length < REGISTRY_PAGE) break;
      from = `${page.at(-1)!.key}\0`;
    }
    if (matches.length === 0) return { status: "not_found", ref };
    if (matches.length > 1)
      return {
        status: "ambiguous",
        ref,
        candidates: matches.map(({ id, name }) => ({ id, name })),
      };
    const [match] = matches;
    return {
      status: "registered",
      identity: { id: match!.id, name: match!.name },
      root: match!.root,
    };
  }

  const scopeRoot = options.servesProject
    ? options.stateRoot
    : options.scopeRoot;
  const defaultScope = basename(scopeRoot ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 64);
  const levels: StoreLevels = {
    caller: options.caller,
    inProject: options.servesProject,
    get projectKey() {
      return options.servesProject
        ? createHash("sha256")
            .update(canonicalRoot(options.stateRoot))
            .digest("hex")
        : undefined;
    },
    warnings: Object.freeze(
      (options.warnings ?? []).map((warning) => Object.freeze({ ...warning })),
    ),
    get defaultScope() {
      if (scopeRoot === undefined) return undefined;
      const bytes =
        options.deviceRoot === undefined
          ? undefined
          : nodeConfigFiles(options.deviceRoot).read("memory-scopes.json");
      if (bytes === undefined) return defaultScope || undefined;
      let aliases: unknown;
      try {
        aliases = JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        refuse(
          "INPUT_INVALID",
          "memory-scopes.json must be a JSON object mapping normalized folder names to memory scopes",
        );
      }
      if (
        typeof aliases !== "object" ||
        aliases === null ||
        Array.isArray(aliases) ||
        Object.entries(aliases).some(
          ([folder, scope]) =>
            !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(folder) ||
            typeof scope !== "string" ||
            !/^[a-z0-9][a-z0-9._:/-]{0,63}$/.test(scope),
        )
      )
        refuse(
          "INPUT_INVALID",
          "memory-scopes.json must map normalized folder names to valid memory scopes (1-64 characters)",
        );
      const scope = Object.hasOwn(aliases, defaultScope)
        ? (aliases as Record<string, string>)[defaultScope]
        : undefined;
      return scope ?? (defaultScope || undefined);
    },
    project(projectOptions?: ProjectStoreOptions) {
      if (!options.servesProject) return Promise.resolve(undefined);
      if (own) return own;
      if (projectOptions?.existing && options.write) return openExistingOwn();
      own = openOwn();
      return own;
    },
    async projects() {
      const device = await deviceOwner();
      const projects: (ProjectIdentity & { current: boolean })[] = [];
      const own = options.servesProject
        ? canonicalRoot(options.stateRoot)
        : undefined;
      let from = REGISTRY_PREFIX;
      while (device) {
        signal?.throwIfAborted();
        const page = device.listRange(REGISTRY_NAMESPACE, {
          from,
          to: REGISTRY_END,
          limit: REGISTRY_PAGE,
        });
        for (const record of page) {
          const id = record.key.slice(REGISTRY_PREFIX.length);
          const entry = registered(record.value);
          if (
            PROJECT_ID.test(id) &&
            entry &&
            /^[A-Za-z0-9._-]{1,64}$/.test(entry.name)
          )
            projects.push({
              id,
              name: entry.name,
              current: own !== undefined && relative(entry.root, own) === "",
            });
        }
        if (page.length < REGISTRY_PAGE) break;
        from = `${page.at(-1)!.key}\0`;
      }
      return projects;
    },
    async peer(
      ref: string,
      probe?: boolean,
      idOnly = false,
    ): Promise<PeerLookup> {
      const found = await lookup(ref, idOnly);
      if (found.status !== "registered") return found;
      if (peers.length >= MAX_PEERS)
        refuse(
          "LIMIT_EXCEEDED",
          `One call reads at most ${MAX_PEERS} other projects`,
        );
      const state = new LocalState(join(found.root, ".forge", "state.sqlite"));
      peers.push(state);
      let lease;
      try {
        lease = await state.acquire(
          false,
          signal,
          undefined,
          probe ? 100 : undefined,
        );
        handles.push(lease);
        if (identityOf(lease.value) !== found.identity.id)
          return { status: "unavailable", identity: found.identity };
      } catch (error) {
        signal?.throwIfAborted();
        if (!probe || !unreachableStore(error)) throw error;
        return { status: "unavailable", identity: found.identity };
      }
      options.onStorePath?.(
        `project/${found.identity.id}`,
        join(found.root, ".forge", "state.sqlite"),
      );
      return {
        status: "found",
        identity: found.identity,
        state: createStateClient({
          owner: lease.value,
          namespace,
          context: context(found.root),
          write: false,
          requestId,
        }),
      };
    },
  };
  return {
    levels,
    async close() {
      const closed = await Promise.allSettled([
        ...handles.map((handle) => handle.close()),
      ]);
      const stores = await Promise.allSettled(
        peers.map((state) => state.close()),
      );
      const errors = [...closed, ...stores].flatMap((result) =>
        result.status === "rejected" ? [result.reason as unknown] : [],
      );
      if (errors.length)
        throw new AggregateError(errors, "Level stores failed to close");
    },
  };
}
