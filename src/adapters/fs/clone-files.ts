import { pathComponent, plainChildName } from "../../contract/file-names.ts";
import {
  fchmodSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdtempSync,
  opendirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import type { BigIntStats } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import {
  dirname,
  basename,
  isAbsolute,
  join,
  parse,
  relative,
  resolve,
  win32,
} from "node:path";
import { ForgeFailure } from "../../contract/failure.ts";
import {
  attempt,
  createPrivateDirectory,
  createPrivateFile,
  errorCode,
  removeDurable,
  publishExclusiveVisible,
  removePrivateDirectory,
  replaceDurable,
  sameFile,
} from "./durable-io.ts";

export type CloneFileArea = "project" | "git" | "common";
export interface CloneMarkerCleanupScheduler {
  /** Monotonic milliseconds, independent of invocation deadlines. */
  now(): number;
  schedule(
    callback: () => void,
    delay: number,
  ): {
    unref(): void;
    cancel(): void;
  };
}
export interface CloneFilesOptions {
  readonly markerCleanup?: CloneMarkerCleanupScheduler;
  /** Null models a legacy writer in injected fixtures. */
  readonly hostIdentity?: string | null;
  readonly processProbe?: (pid: number) => void;
  readonly beforeOwnerPublish?: (temporary: string) => void;
  readonly processStartTime?: (pid: number) => string | undefined;
  readonly projectRoot: string;
  readonly gitDirectory: string;
  readonly commonDirectory: string;
  readonly read: boolean;
  readonly write: boolean;
  readonly signal: AbortSignal;
  readonly deadline?: number;
  readonly deadlineNow?: () => number;
  readonly maxBytes?: number;
}
export interface CloneFileCondition {
  readonly expected?: string | null;
  readonly area?: CloneFileArea;
}
export interface CloneFileWriteOptions extends CloneFileCondition {
  readonly executable?: boolean;
}
export type CloneLaneState = "missing" | "worktree" | "empty" | "leftover";
export interface CloneFilesService {
  canonicalDirectory(path: string): string;
  readonly root: string;
  readonly roots: Readonly<Record<CloneFileArea, string>>;
  read(
    path: string,
    maxBytes: number,
    area?: CloneFileArea,
  ): string | undefined;
  write(path: string, text: string, options?: CloneFileWriteOptions): void;
  remove(path: string, options?: CloneFileCondition): void;
  inspect(path: string, area?: CloneFileArea): CloneFileInspection | undefined;
  safeLanePath?(path: string, submodule?: boolean): boolean;
  temporaryIndex?(): { path: string; release(): void };
  reserveLane?(
    path: string,
    lanes: string,
  ): { owned(): boolean; abandon(): void };
  lane(path: string, lanes: string, modulePath?: string): CloneLaneState;
  laneDiscard(
    path: string,
    lanes: string,
    entries: readonly string[],
  ): string | undefined;
  laneSweep(
    path: string,
    lanes: string,
    milliseconds: number,
  ): Promise<string | undefined>;
  list(
    path: string,
    maxEntries: number,
    area?: CloneFileArea,
  ): readonly string[];
  /** Relative paths use common. Recoverable locks use owner-marked directories, never Git lock files. */
  lock(
    paths: readonly string[],
    options?: { readonly recoverDeadOwner?: boolean },
  ): CloneFileLock;
}
export interface CloneFileLock {
  release(): void;
}
export interface CloneFilesLease {
  readonly service: CloneFilesService;
  close(): void;
}
interface CloneFilesTestHooks {
  beforeCommit?(): void;
  afterClaim?(): void;
  sweepTimer?(callback: () => void, milliseconds: number): () => void;
}
export interface CloneFileInspection {
  readonly regular: boolean;
  readonly executable: boolean;
  readonly size: number;
}

const MAX_BYTES = 1_048_576;
export const MAX_PROJECT_FILE_BYTES: number = 32 * MAX_BYTES;
export interface ProjectFileBytes {
  read(path: string, maxBytes: number): Uint8Array | undefined;
  create(path: string, bytes: Uint8Array): void;
}
function failure(code: string, message: string): never {
  throw new ForgeFailure({
    code,
    message,
    retry:
      code === "LOCK_CLEANUP_LIMIT"
        ? "safe"
        : code === "INPUT_CONFLICT"
          ? "reconcile_first"
          : "never",
  });
}
/** Untagged times may depend on locale or timezone and cannot prove PID reuse. */
function startTimeFormat(value: string | undefined): string | undefined {
  const match = value?.match(
    /^(linux-starttime-v1|win32-filetime-v1|darwin-lstart-utc-v1):(.+)$/,
  );
  if (!match) return undefined;
  const format = match[1]!,
    time = match[2]!;
  if (format !== "darwin-lstart-utc-v1")
    return /^[1-9]\d*$/.test(time) ? format : undefined;
  const instant = Date.parse(time);
  return Number.isFinite(instant) && new Date(instant).toISOString() === time
    ? format
    : undefined;
}
const hostMarkerScheduler: CloneMarkerCleanupScheduler = {
  now: () => performance.now(),
  schedule(callback, delay) {
    const timer = setTimeout(callback, delay);
    return { unref: () => timer.unref(), cancel: () => clearTimeout(timer) };
  },
};
class MarkerCleanup {
  private readonly pending = new Map<
    () => void,
    { delay: number; due: number }
  >();
  private slots = 0;
  private running = false;
  private due = Infinity;
  private timer:
    ReturnType<CloneMarkerCleanupScheduler["schedule"]> | undefined;
  private readonly scheduler: CloneMarkerCleanupScheduler;
  constructor(scheduler: CloneMarkerCleanupScheduler) {
    this.scheduler = scheduler;
  }
  reserve(): () => void {
    // Held locks reserve recovery capacity before they can leave a failed marker.
    if (this.slots === 128)
      failure(
        "LOCK_CLEANUP_LIMIT",
        "Recoverable lock cleanup capacity is full; retry after cleanup",
      );
    this.slots += 1;
    return () => {
      this.slots -= 1;
    };
  }
  defer(cleanup: () => void): void {
    if (this.pending.has(cleanup)) return;
    this.pending.set(cleanup, { delay: 100, due: this.scheduler.now() + 100 });
    this.arm();
  }
  complete(cleanup: () => void): void {
    if (this.pending.delete(cleanup)) this.arm();
  }
  retry(opportunistic = false): void {
    const batch: [() => void, { delay: number; due: number }][] = [];
    for (const entry of this.pending) {
      if (opportunistic || entry[1].due <= this.scheduler.now())
        batch.push(entry);
      if (batch.length === 8) break;
    }
    this.running = true;
    for (const [cleanup, retry] of batch) {
      try {
        cleanup();
      } catch {
        retry.delay = Math.min(retry.delay * 2, 30_000);
        retry.due = this.scheduler.now() + retry.delay;
        this.pending.delete(cleanup);
        this.pending.set(cleanup, retry);
      }
    }
    this.running = false;
    this.arm();
  }
  private arm(): void {
    if (this.running) return;
    const due = Math.min(
      ...[...this.pending.values()].map((retry) => retry.due),
    );
    if (due === this.due) return;
    this.timer?.cancel();
    this.timer = undefined;
    this.due = due;
    if (due === Infinity) return;
    this.timer = this.scheduler.schedule(
      () => {
        this.timer = undefined;
        this.due = Infinity;
        this.retry();
      },
      Math.max(0, due - this.scheduler.now()),
    );
    this.timer.unref();
  }
}
const markerCleanupHosts = new WeakMap<
  CloneMarkerCleanupScheduler,
  MarkerCleanup
>();
export function lockHostIdentity(
  readHostname: () => string = hostname,
): string {
  try {
    const name = readHostname().trim().toLowerCase();
    return name
      ? createHash("sha256").update(name).digest("hex").slice(0, 16)
      : "unknown";
  } catch {
    return "unknown";
  }
}
function validHostIdentity(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{16}$/.test(value);
}
function refuseLockOwner(
  code: string,
  reason: string,
  paths: readonly string[],
  kind = "marker",
): never {
  const directory = dirname(paths[0]!).split("\\").join("/");
  const message = `${reason}, remove the named ${kind} file${paths.length === 1 ? "" : "s"} ${paths.join(", ")} and then its now-empty lock directory ${directory}`;
  // Readers may catch the refusal to keep the ref; stderr still reports why.
  process.emitWarning(message, { code });
  failure(code, message);
}
export function checkUnpublishedLockOwner(
  target: string,
  names: readonly string[],
  relativePath: string,
): void {
  if (names.length === 0)
    failure(
      "INPUT_CONFLICT",
      `The lock owner may still be starting. Retry first. If this persists, stop Forge processes on every host sharing this Git directory, then remove the lock directory ${relativePath} only if it is still empty.`,
    );
  if (
    !names.every(
      (name) =>
        /^\.forge-owner-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/.test(
          name,
        ) && stat(join(target, name))?.isFile(),
    )
  )
    return;
  refuseLockOwner(
    "INPUT_CONFLICT",
    "Recoverable exclusion lock has an unpublished owner; retry first; if the refusal persists, stop Forge processes on every host that shares this Git directory; confirm the lock directory still holds only the named temp files",
    names.map((name) => `${relativePath}/${name}`),
    "temp",
  );
}
export function checkLockHost(
  marker: string,
  hostIdentity: string | undefined,
  relativePath: string,
): void {
  const info = stat(marker);
  if (!info?.isFile() || info.isSymbolicLink() || info.size > 512n)
    failure("INPUT_CONFLICT", "Lock owner host cannot be inspected safely");
  let record: unknown;
  try {
    const text = readFileSync(marker, "utf8");
    if (!text.trim()) return;
    record = JSON.parse(text);
  } catch {
    failure("INPUT_CONFLICT", "Lock owner host cannot be read safely");
  }
  if (
    typeof record === "object" &&
    record !== null &&
    "hostIdentity" in record &&
    (!validHostIdentity(record.hostIdentity) ||
      record.hostIdentity !== hostIdentity)
  ) {
    const ownerHost = validHostIdentity(record.hostIdentity)
      ? record.hostIdentity
      : record.hostIdentity === "unknown"
        ? "unknown"
        : "invalid";
    refuseLockOwner(
      "LOCK_FOREIGN_HOST",
      `Foreign host id ${ownerHost} holds ${relativePath}; run the command on host id ${ownerHost}, or after confirming that machine is down`,
      [relativePath],
    );
  }
}
export function lockDirectory(
  target: string,
  startTime?: (pid: number) => string | undefined,
): CloneFileLock {
  const pending =
    markerCleanupHosts.get(hostMarkerScheduler) ??
    new MarkerCleanup(hostMarkerScheduler);
  markerCleanupHosts.set(hostMarkerScheduler, pending);
  pending.retry(true);
  const free = pending.reserve();
  try {
    return recoverableLock(
      target,
      pending,
      free,
      startTime,
      undefined,
      lockHostIdentity(),
    );
  } catch (error) {
    free();
    throw error;
  }
}
/** Owner filenames make dead-owner cleanup generation-specific; unknown locks stay untouched. */
function recoverableLock(
  target: string,
  pending: MarkerCleanup,
  complete: () => void,
  startTime?: (pid: number) => string | undefined,
  processProbe?: (pid: number) => void,
  hostIdentity?: string,
  relativePath = basename(target),
  beforeOwnerPublish?: (temporary: string) => void,
): CloneFileLock {
  const owner = "owner-" + process.pid + "-" + randomUUID();
  const conflict = () =>
    failure(
      "INPUT_CONFLICT",
      "Recoverable exclusion lock is held; inspect its owner before retrying",
    );
  const removeEmpty = () => {
    try {
      removePrivateDirectory(target);
    } catch (error) {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(errorCode(error) ?? ""))
        throw error;
    }
  };
  const release = (name: string, identity: BigIntStats) => {
    const info = stat(target);
    if (
      !info?.isDirectory() ||
      info.isSymbolicLink() ||
      !sameFile(info, identity)
    )
      return;
    try {
      removeDurable(join(target, name));
    } catch (error) {
      if (errorCode(error) === "ENOENT") return;
      if (stat(join(target, name)) === null) throw error;
      throw Object.assign(
        new Error("Clone lock marker cleanup pending", { cause: error }),
        { code: "LOCK_CLEANUP_PENDING" },
      );
    }
    removeEmpty();
  };
  const existing = stat(target);
  const lockEntries = () => {
    try {
      return readdirSync(target);
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT") conflict();
      if (code !== "EPERM") throw error;
      const current = stat(target);
      if (!current || !sameFile(current, existing!)) conflict();
      throw error;
    }
  };
  if (existing !== null) {
    if (!existing.isDirectory() || existing.isSymbolicLink()) conflict();
    const names = lockEntries();
    const name = names.length === 1 ? names[0] : undefined;
    const match = name?.match(/^owner-([1-9]\d*)-[0-9a-f-]{36}$/);
    if (!match) {
      checkUnpublishedLockOwner(target, names, relativePath);
      conflict();
    }
    checkLockHost(join(target, name!), hostIdentity, `${relativePath}/${name}`);
    let dead = false;
    try {
      if (processProbe) processProbe(Number(match![1]));
      else process.kill(Number(match![1]), 0);
      const marker = join(target, name!);
      const info = stat(marker);
      if (
        startTime &&
        info?.isFile() &&
        !info.isSymbolicLink() &&
        info.size <= 512n
      ) {
        try {
          const record: unknown = JSON.parse(readFileSync(marker, "utf8"));
          if (
            typeof record === "object" &&
            record !== null &&
            "startTime" in record &&
            typeof record.startTime === "string" &&
            record.startTime !== ""
          ) {
            const current = startTime(Number(match![1]));
            const format = startTimeFormat(record.startTime);
            dead =
              format !== undefined &&
              format === startTimeFormat(current) &&
              current !== record.startTime;
          }
        } catch {
          // Empty legacy markers and unreadable identities retain PID-only handling.
        }
      }
    } catch (error) {
      dead = errorCode(error) === "ESRCH";
    }
    if (!dead) conflict();
    release(name!, existing);
  }
  // mkdir is exclusive on every platform. A directory rename can replace a file on Windows.
  // An empty directory has no proven owner, including while its creator publishes the marker.
  try {
    createPrivateDirectory(target);
  } catch (error) {
    if (errorCode(error) === "EEXIST") conflict();
    throw error;
  }
  const identity = stat(target)!;
  const temporary = join(target, `.forge-owner-${randomUUID()}.tmp`);
  try {
    const fd = createPrivateFile(temporary, false);
    try {
      const created = startTime?.(process.pid);
      if (created !== undefined || hostIdentity !== undefined) {
        writeFileSync(fd, JSON.stringify({ startTime: created, hostIdentity }));
        fsyncSync(fd);
      }
    } finally {
      closeSync(fd);
    }
    beforeOwnerPublish?.(temporary);
    const current = stat(target);
    if (!current || !sameFile(current, identity)) conflict();
    replaceDurable(temporary, join(target, owner));
  } catch (error) {
    const current = stat(target);
    if (current && sameFile(current, identity)) {
      if (stat(temporary)) removeDurable(temporary);
      removeEmpty();
    }
    throw error;
  }
  let released = false;
  const cleanup = () => {
    if (released) return;
    try {
      release(owner, identity);
      released = true;
      pending.complete(cleanup);
      complete();
    } catch (error) {
      pending.defer(cleanup);
      throw error;
    }
  };
  return { release: cleanup };
}
function active(options: CloneFilesOptions): void {
  options.signal.throwIfAborted();
  if (
    options.deadline !== undefined &&
    (options.deadlineNow ?? Date.now)() >= options.deadline
  )
    failure(
      "INVOCATION_TIMEOUT",
      "Clone file service invocation deadline expired",
    );
}
function boundedLimit(value: number, ceiling: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > ceiling)
    failure(
      "INPUT_INVALID",
      `File byte limit must be an integer from 1 to ${ceiling}`,
    );
  return value;
}
function stat(path: string): BigIntStats | null {
  try {
    return lstatSync(path, { bigint: true });
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
}
function directory(path: string): void {
  const info = stat(path);
  if (info === null || !info.isDirectory() || info.isSymbolicLink())
    failure(
      "INPUT_INVALID",
      "Clone file root or parent must be an existing directory without symlinks",
    );
}
function validateRoot(path: string): string {
  if (!isAbsolute(path))
    failure("INPUT_INVALID", "Clone file roots must be absolute");
  const root = resolve(path);
  let current = parse(root).root;
  directory(current);
  for (const segment of relative(current, root)
    .split(/[\\/]/)
    .filter(Boolean)) {
    current = join(current, segment);
    directory(current);
  }
  return realpathSync.native(root);
}
function segmentsOf(path: string): readonly string[] {
  if (path.length > 4096)
    failure(
      "INPUT_INVALID",
      "Clone file path exceeds the platform path safety ceiling",
    );
  const segments = path.split("/");
  if (
    isAbsolute(path) ||
    win32.isAbsolute(path) ||
    path.includes("\\") ||
    segments.some(
      (segment) =>
        segment === "" ||
        segment === "." ||
        segment === ".." ||
        /[<>:"|?*]/.test(segment) ||
        [...segment].some((character) => character.charCodeAt(0) < 32) ||
        /[. ]$/.test(segment) ||
        /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(segment),
    )
  )
    failure(
      "INPUT_INVALID",
      "Clone file path must be a strict relative path without platform aliases",
    );
  return segments;
}
function regular(info: BigIntStats): void {
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n)
    failure(
      "INPUT_INVALID",
      "Clone files must be regular files without symlinks or hard links",
    );
}
function sameCapturedFile(
  before: BigIntStats | null,
  claimed: BigIntStats | null,
  beforeHash: string | null,
  claimedHash: string | null,
  claimedText: string | undefined,
  expected: string,
): boolean {
  return (
    before !== null &&
    claimed !== null &&
    sameFile(before, claimed) &&
    before.size === claimed.size &&
    before.mtimeNs === claimed.mtimeNs &&
    beforeHash === claimedHash &&
    claimedText === expected
  );
}

/** Resolve parent aliases (including Windows short names), never a final lock symlink. */
function canonicalLockPath(path: string): string {
  if (!isAbsolute(path))
    failure("INPUT_INVALID", "Clone lock path belongs to another platform");
  const absolute = process.platform === "win32" ? resolve(path) : path;
  const suffix = [basename(absolute)];
  let ancestor = dirname(absolute);
  for (;;) {
    try {
      return join(realpathSync.native(ancestor), ...suffix);
    } catch (error) {
      if (errorCode(error) !== "ENOENT" || dirname(ancestor) === ancestor)
        throw error;
      suffix.unshift(basename(ancestor));
      ancestor = dirname(ancestor);
    }
  }
}

const laneLocal = (candidate: string): boolean =>
  (process.platform === "win32"
    ? /^[A-Za-z]:[\\/]/.test(candidate)
    : /^\/(?!\/)/.test(candidate)) &&
  !candidate
    .split(/[\\/]/)
    .some((segment) => segment === "." || segment === "..");
const modulePart = (part: string) =>
  pathComponent(part) && !/^\.git$/i.test(part);
const laneRefused = (): never =>
  failure(
    "INPUT_INVALID",
    "Lane path checks take a local absolute path inside a .worktrees directory",
  );
const laneWithin = (base: string, target: string): void => {
  const inside = relative(base, target);
  if (!inside || /^\.\.(?:[\\/]|$)/.test(inside) || isAbsolute(inside))
    laneRefused();
};
function laneChecks(path: string, lanes: string): void {
  if (!laneLocal(path) || !laneLocal(lanes) || basename(lanes) !== ".worktrees")
    laneRefused();
  laneWithin(lanes, path);
}
function laneResolve(path: string): string {
  let target = path;
  const rest: string[] = [];
  for (;;)
    try {
      target = join(realpathSync.native(target), ...rest);
      break;
    } catch (error) {
      if (errorCode(error) !== "ENOENT" || dirname(target) === target)
        throw error;
      rest.unshift(basename(target));
      target = dirname(target);
    }
  return target;
}
function laneTarget(path: string, lanes: string): string {
  const target = laneResolve(path);
  laneWithin(realpathSync.native(lanes), target);
  return target;
}
const laneSweepTimer = (
  callback: () => void,
  milliseconds: number,
): (() => void) => {
  const timer = setTimeout(callback, milliseconds);
  return () => clearTimeout(timer);
};
function createCloneFilesAccess(
  options: CloneFilesOptions,
  hooks: CloneFilesTestHooks = {},
  ceiling: number = MAX_BYTES,
): {
  readonly service: CloneFilesService;
  readonly readBytes: (
    path: string,
    maxBytes: number,
  ) => Uint8Array | undefined;
  readonly replaceKeepingMode: (
    path: string,
    text: string,
    expected: string | null,
  ) => void;
  readonly create: ProjectFileBytes["create"];
  readonly close: () => void;
} {
  active(options);
  const limit = boundedLimit(options.maxBytes ?? ceiling, ceiling);
  const roots: Readonly<Record<CloneFileArea, string>> = Object.freeze({
    project: validateRoot(options.projectRoot),
    git: validateRoot(options.gitDirectory),
    common: validateRoot(options.commonDirectory),
  });
  let closed = false;
  interface OwnedLock {
    readonly target: string;
    readonly area: CloneFileArea;
    readonly path: string;
    readonly fd: number;
    readonly identity: BigIntStats;
    readonly nonce: Buffer;
    written: number;
    released: boolean;
  }
  const locks = new Set<OwnedLock>();
  const recoverable = new Set<CloneFileLock>();
  const pendingCleanup = new Set<CloneFileLock>();
  const scheduler = options.markerCleanup ?? hostMarkerScheduler;
  const candidateHost = options.hostIdentity ?? lockHostIdentity();
  const hostIdentity =
    options.hostIdentity === null
      ? undefined
      : validHostIdentity(candidateHost)
        ? candidateHost
        : "unknown";
  const markerCleanup =
    markerCleanupHosts.get(scheduler) ?? new MarkerCleanup(scheduler);
  markerCleanupHosts.set(scheduler, markerCleanup);
  function checkActive(): void {
    if (closed) failure("SERVICE_EXPIRED", "Clone file service has closed");
    active(options);
  }
  function targetFor(
    area: CloneFileArea,
    path: string,
    createParents = false,
    inspectFinal = false,
    cleanup = false,
  ): string {
    if (!cleanup) checkActive();
    const root = roots[area];
    if (root === undefined) failure("INPUT_INVALID", "Unknown clone file area");
    validateRoot(root);
    const segments = segmentsOf(path);
    let current = root;
    for (const segment of segments.slice(0, -1)) {
      current = join(current, segment);
      let info = stat(current);
      if (info === null && createParents) {
        checkActive();
        try {
          createPrivateDirectory(current);
        } catch (error) {
          if (errorCode(error) !== "EEXIST") throw error;
        }
        info = stat(current);
      }
      if (info !== null && (!info.isDirectory() || info.isSymbolicLink()))
        failure(
          "INPUT_INVALID",
          "Clone file parents must be directories without symlinks",
        );
    }
    const target = join(root, ...segments);
    const info = stat(target);
    if (info !== null && !inspectFinal) regular(info);
    return target;
  }
  function readBytes(
    area: CloneFileArea,
    path: string,
    maxBytes: number,
  ): Uint8Array | undefined {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > limit)
      failure("INPUT_INVALID", "Clone file byte budget is invalid");
    const max = maxBytes;
    const target = targetFor(area, path);
    const before = stat(target);
    if (before === null) return undefined;
    let fd: number;
    try {
      fd = openSync(
        target,
        constants.O_RDONLY |
          (constants.O_NOFOLLOW ?? 0) |
          (constants.O_NONBLOCK ?? 0),
      );
    } catch (error) {
      if (errorCode(error) === "ENOENT") return undefined;
      throw error;
    }
    try {
      const opened = fstatSync(fd, { bigint: true });
      regular(opened);
      if (!sameFile(before, opened))
        failure("INPUT_CONFLICT", "Clone file changed while opening");
      if (opened.size > BigInt(max))
        failure("LIMIT_EXCEEDED", "Clone file exceeds the declared byte limit");
      const buffer = Buffer.alloc(max + 1);
      let count = 0;
      while (count < buffer.length) {
        checkActive();
        const progress = readSync(
          fd,
          buffer,
          count,
          buffer.length - count,
          null,
        );
        if (progress === 0) break;
        count += progress;
      }
      if (count > max)
        failure("LIMIT_EXCEEDED", "Clone file exceeds the declared byte limit");
      const after = fstatSync(fd, { bigint: true });
      regular(after);
      const current = stat(targetFor(area, path));
      if (
        current === null ||
        !sameFile(opened, current) ||
        opened.size !== after.size ||
        opened.mtimeNs !== after.mtimeNs ||
        opened.ctimeNs !== after.ctimeNs
      )
        failure("INPUT_CONFLICT", "Clone file changed during read");
      return buffer.subarray(0, count);
    } finally {
      closeSync(fd);
    }
  }
  function readFile(
    area: CloneFileArea,
    path: string,
    maxBytes: number,
  ): string | undefined {
    const bytes = readBytes(area, path, boundedLimit(maxBytes, limit));
    if (bytes === undefined) return undefined;
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        bytes,
      );
    } catch {
      failure("INPUT_INVALID", "Clone file content must be valid UTF-8");
    }
  }
  function mutation(
    area: CloneFileArea,
    path: string,
    condition: CloneFileCondition,
    text?: string | Uint8Array,
    executable = false,
    keepMode = false,
  ): void {
    checkActive();
    if (!options.write)
      failure(
        "EFFECT_UNDECLARED",
        "Clone file mutation requires the declared files:write effect",
      );
    if (text !== undefined && Buffer.byteLength(text) > limit)
      failure("LIMIT_EXCEEDED", "Clone file exceeds the declared byte limit");
    if (typeof text === "string" && !text.isWellFormed())
      failure("INPUT_INVALID", "Clone file text must be valid Unicode");
    const target = targetFor(area, path);
    if (text === undefined && stat(target) === null) {
      if (condition.expected !== undefined && condition.expected !== null)
        failure(
          "INPUT_CONFLICT",
          "Clone file no longer matches expected content",
        );
      return;
    }
    if (condition.expected === null && stat(target) !== null)
      failure("INPUT_CONFLICT", "Clone file already exists");
    targetFor(area, path, true);
    const lock = `${target}.lock`;
    let fd: number;
    try {
      fd = createPrivateFile(lock, executable);
    } catch (error) {
      if (errorCode(error) === "EEXIST")
        failure(
          "INPUT_CONFLICT",
          "Clone file is locked by another writer; inspect its lock before retrying",
        );
      throw error;
    }
    let promoted = false;
    const identity = fstatSync(fd, { bigint: true });
    let quarantine: string | undefined;
    let claimed: string | undefined;
    function restoreClaim(): void {
      if (claimed === undefined || stat(claimed) === null) return;
      try {
        publishExclusiveVisible(claimed, target);
      } catch {
        failure(
          "INPUT_CONFLICT",
          `Concurrent replacement preserved; reconcile the original in ${quarantine}`,
        );
      }
      removeDurable(claimed);
    }
    try {
      const captured = stat(target);
      const current = readFile(area, path, limit) ?? null;
      const capturedHash =
        current === null
          ? null
          : createHash("sha256").update(current, "utf8").digest("hex");
      const afterRead = stat(target);
      if (
        (captured === null) !== (afterRead === null) ||
        (captured !== null &&
          afterRead !== null &&
          (!sameFile(captured, afterRead) ||
            captured.size !== afterRead.size ||
            captured.mtimeNs !== afterRead.mtimeNs))
      )
        failure(
          "INPUT_CONFLICT",
          "Clone file identity changed during its initial read",
        );
      if (condition.expected !== undefined && current !== condition.expected)
        failure(
          "INPUT_CONFLICT",
          "Clone file no longer matches expected content",
        );
      if (text !== undefined) {
        writeFileSync(fd, text, "utf8");
        if (keepMode && captured !== null) {
          const mode = Number(captured.mode & 0o777n);
          if ((mode & 0o200) === 0)
            failure("INPUT_INVALID", "Clone file is read-only");
          if (process.platform !== "win32") fchmodSync(fd, mode);
        }
        fsyncSync(fd);
      }
      hooks.beforeCommit?.();
      checkActive();
      const lockNow = stat(lock);
      if (
        lockNow === null ||
        !sameFile(identity, lockNow) ||
        lockNow.nlink !== 1n
      )
        failure("INPUT_CONFLICT", "Clone file lock changed before commit");
      if (condition.expected !== undefined) {
        if (condition.expected !== null) {
          quarantine = join(dirname(target), `.forge-restore-${randomUUID()}`);
          createPrivateDirectory(quarantine);
          claimed = join(quarantine, "original");
          targetFor(area, path);
          try {
            replaceDurable(target, claimed);
          } catch (error) {
            if (errorCode(error) === "ENOENT")
              failure("INPUT_CONFLICT", "Clone file disappeared before commit");
            throw error;
          }
          const claimedPath = relative(roots[area], claimed)
            .split("\\")
            .join("/");
          const claimedIdentity = stat(claimed);
          const claimedText = readFile(area, claimedPath, limit);
          const claimedHash =
            claimedText === undefined
              ? null
              : createHash("sha256").update(claimedText, "utf8").digest("hex");
          // Claim before comparing: a changed target can be restored without overwriting a new one.
          if (
            !sameCapturedFile(
              captured,
              claimedIdentity,
              capturedHash,
              claimedHash,
              claimedText,
              condition.expected,
            )
          ) {
            restoreClaim();
            failure(
              "INPUT_CONFLICT",
              "Clone file changed before commit; its replacement was restored",
            );
          }
          hooks.afterClaim?.();
        }
        checkActive();
        if (text !== undefined) {
          try {
            publishExclusiveVisible(lock, target);
          } catch (error) {
            if (errorCode(error) === "EEXIST")
              failure(
                "INPUT_CONFLICT",
                "A concurrent clone file replacement was preserved",
              );
            throw error;
          }
          try {
            removeDurable(lock);
          } catch (error) {
            const published = stat(target);
            if (
              condition.expected === null &&
              published !== null &&
              sameFile(published, identity)
            )
              removeDurable(target);
            throw error;
          }
          promoted = true;
        }
        if (claimed !== undefined && stat(claimed) !== null)
          removeDurable(claimed);
      } else if (text === undefined) {
        if (current !== null) {
          targetFor(area, path);
          removeDurable(target);
        }
      } else if (
        current !== text ||
        (process.platform !== "win32" &&
          ((stat(target)?.mode ?? 0n) & 0o111n) !== (executable ? 0o100n : 0n))
      ) {
        closeSync(fd);
        fd = -1;
        targetFor(area, path);
        checkActive();
        replaceDurable(lock, target);
        promoted = true;
      }
    } catch (error) {
      restoreClaim();
      throw error;
    } finally {
      if (fd !== -1) closeSync(fd);
      const remaining = stat(lock);
      if (!promoted && remaining !== null && sameFile(remaining, identity))
        removeDurable(lock);
      if (
        quarantine !== undefined &&
        (claimed === undefined || stat(claimed) === null)
      )
        removePrivateDirectory(quarantine);
    }
  }
  function releaseLock(lock: OwnedLock): void {
    if (lock.released) return;
    lock.released = true;
    locks.delete(lock);
    try {
      try {
        targetFor(lock.area, lock.path, false, true, true);
      } catch (error) {
        if (error instanceof ForgeFailure) return;
        throw error;
      }
      const candidate = stat(lock.target);
      if (
        candidate === null ||
        !candidate.isFile() ||
        candidate.isSymbolicLink() ||
        candidate.nlink !== 1n ||
        !sameFile(candidate, lock.identity)
      )
        return;
      const opened = fstatSync(lock.fd, { bigint: true });
      if (
        !sameFile(opened, lock.identity) ||
        opened.nlink !== 1n ||
        opened.size !== BigInt(lock.written)
      )
        return;
      const actual = Buffer.alloc(lock.written + 1);
      let count = 0;
      while (count < actual.length) {
        const progress = readSync(
          lock.fd,
          actual,
          count,
          actual.length - count,
          count,
        );
        if (progress === 0) break;
        count += progress;
      }
      if (
        count !== lock.written ||
        !actual.subarray(0, count).equals(lock.nonce.subarray(0, lock.written))
      )
        return;
      const final = stat(lock.target);
      if (
        final !== null &&
        sameFile(final, lock.identity) &&
        final.nlink === 1n
      )
        removeDurable(lock.target);
    } finally {
      closeSync(lock.fd);
    }
  }
  function releaseAll(
    owned: readonly OwnedLock[],
    held: readonly CloneFileLock[] = [],
  ): void {
    const errors: unknown[] = [];
    for (const lock of held) {
      if (!recoverable.delete(lock) && !pendingCleanup.has(lock)) continue;
      // Caller release frees its slot even while the marker still excludes other owners.
      pendingCleanup.add(lock);
      try {
        lock.release();
        pendingCleanup.delete(lock);
      } catch (error) {
        errors.push(error);
      }
    }
    for (const lock of owned) {
      try {
        releaseLock(lock);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0)
      throw new AggregateError(errors, "Clone lock cleanup failed");
  }
  function acquire(
    paths: readonly string[],
    lockOptions?: { readonly recoverDeadOwner?: boolean },
  ): CloneFileLock {
    checkActive();
    if (!options.write)
      failure(
        "EFFECT_UNDECLARED",
        "Clone lock acquisition requires the declared files:write effect",
      );
    if (paths.length > 3 || locks.size + recoverable.size + paths.length > 3)
      failure(
        "LIMIT_EXCEEDED",
        "Clone service may hold at most three exclusion locks",
      );
    const seen = new Set<string>();
    const plans = paths.map((path) => {
      let area: CloneFileArea = "common";
      let local = path;
      if (isAbsolute(path) || win32.isAbsolute(path)) {
        const canonical = canonicalLockPath(path);
        const matched = (["common", "git"] as const).find((candidate) => {
          const localPath = relative(roots[candidate], canonical);
          return (
            localPath !== "" &&
            !localPath.startsWith(
              `..${process.platform === "win32" ? "\\" : "/"}`,
            ) &&
            localPath !== ".." &&
            !isAbsolute(localPath)
          );
        });
        if (matched === undefined)
          failure(
            "INPUT_INVALID",
            "Clone locks must stay inside verified Git metadata roots",
          );
        area = matched;
        local = relative(roots[area], canonical).split("\\").join("/");
      }
      if (!local.endsWith(".lock"))
        failure(
          "INPUT_INVALID",
          "Clone exclusion paths must name native .lock files",
        );
      const target = targetFor(
        area,
        local,
        false,
        lockOptions?.recoverDeadOwner,
      );
      const identity =
        process.platform === "win32" ? target.toLowerCase() : target;
      if (seen.has(identity))
        failure("INPUT_INVALID", "Clone exclusion lock paths must be unique");
      seen.add(identity);
      return { area, path: local, target };
    });
    markerCleanup.retry(true);
    if (lockOptions?.recoverDeadOwner) {
      const held: CloneFileLock[] = [];
      const result = {
        release() {
          releaseAll([], held);
        },
      };
      try {
        for (const plan of plans) {
          const free = markerCleanup.reserve();
          try {
            targetFor(plan.area, plan.path, true, true);
            const lock = recoverableLock(
              plan.target,
              markerCleanup,
              () => {
                free();
                pendingCleanup.delete(lock);
              },
              options.processStartTime,
              options.processProbe,
              hostIdentity,
              relative(roots.project, plan.target).split("\\").join("/"),
              options.beforeOwnerPublish,
            );
            held.push(lock);
            recoverable.add(lock);
          } catch (error) {
            free();
            throw error;
          }
        }
        return result;
      } catch (error) {
        result.release();
        throw error;
      }
    }
    const acquired: OwnedLock[] = [];
    try {
      for (const plan of plans) {
        checkActive();
        targetFor(plan.area, plan.path, true);
        let fd: number;
        try {
          fd = createPrivateFile(plan.target, false, "wx+");
        } catch (error) {
          if (errorCode(error) === "EEXIST")
            failure(
              "INPUT_CONFLICT",
              "A native Git exclusion lock already exists",
            );
          throw error;
        }
        const lock: OwnedLock = {
          ...plan,
          fd,
          identity: fstatSync(fd, { bigint: true }),
          nonce: Buffer.from(`${randomUUID()}\n`),
          written: 0,
          released: false,
        };
        locks.add(lock);
        acquired.push(lock);
        while (lock.written < lock.nonce.length) {
          const progress = writeSync(
            fd,
            lock.nonce,
            lock.written,
            lock.nonce.length - lock.written,
            lock.written,
          );
          if (progress <= 0)
            throw new Error("Clone lock write made no progress");
          lock.written += progress;
        }
        fsyncSync(fd);
        checkActive();
      }
      return Object.freeze({
        release(): void {
          releaseAll(acquired);
        },
      });
    } catch (error) {
      releaseAll(acquired);
      throw error;
    }
  }
  const service: CloneFilesService = Object.freeze({
    canonicalDirectory(path: string): string {
      checkActive();
      if (!options.read)
        failure(
          "EFFECT_UNDECLARED",
          "Directory resolution requires files:read",
        );
      return dirname(canonicalLockPath(path + "/.forge-probe"));
    },
    get root(): string {
      checkActive();
      return roots.project;
    },
    get roots(): Readonly<Record<CloneFileArea, string>> {
      checkActive();
      return roots;
    },
    read(
      path: string,
      maxBytes: number,
      area: CloneFileArea = "project",
    ): string | undefined {
      checkActive();
      if (!options.read)
        failure(
          "EFFECT_UNDECLARED",
          "Clone file reads require the declared files:read effect",
        );
      return readFile(area, path, maxBytes);
    },
    write(
      path: string,
      text: string,
      condition: CloneFileWriteOptions = {},
    ): void {
      mutation(
        condition.area ?? "project",
        path,
        condition,
        text,
        condition.executable ?? false,
      );
    },
    remove(path: string, condition: CloneFileCondition = {}): void {
      mutation(condition.area ?? "project", path, condition);
    },
    inspect(
      path: string,
      area: CloneFileArea = "project",
    ): CloneFileInspection | undefined {
      checkActive();
      if (!options.read)
        failure(
          "EFFECT_UNDECLARED",
          "Clone file inspection requires the declared files:read effect",
        );
      const info = stat(targetFor(area, path, false, true));
      checkActive();
      if (info === null) return undefined;
      const regularFile =
        info.isFile() && !info.isSymbolicLink() && info.nlink === 1n;
      return {
        regular: regularFile,
        executable:
          regularFile &&
          (process.platform === "win32" || (info.mode & 0o111n) !== 0n),
        size: Number(info.size),
      };
    },
    safeLanePath(path: string, submodule = false) {
      return path.split("/").every(submodule ? modulePart : plainChildName);
    },
    temporaryIndex() {
      checkActive();
      if (!options.write)
        failure("EFFECT_UNDECLARED", "Temporary index requires write access");
      const folder = mkdtempSync(
        join(validateRoot(roots.common), "forge-index-"),
      );
      const path = join(folder, "index");
      return {
        path,
        release() {
          if (stat(path)) removeDurable(path);
          removePrivateDirectory(folder);
        },
      };
    },
    reserveLane(path: string, lanes: string) {
      checkActive();
      if (!options.write || !options.read)
        failure("EFFECT_UNDECLARED", "Lane creation requires file access");
      laneChecks(path, lanes);
      if (stat(lanes) === null) createPrivateDirectory(lanes);
      if (stat(path) !== null)
        failure("INPUT_CONFLICT", "Lane directory already exists");
      const target = laneTarget(path, lanes);
      createPrivateDirectory(target);
      const identity = lstatSync(target, { bigint: true });
      const owned = () => {
        const current = stat(path);
        return (
          !!current && current.isDirectory() && sameFile(identity, current)
        );
      };
      return {
        owned,
        abandon() {
          if (owned()) removePrivateDirectory(target);
        },
      };
    },
    lane(path: string, lanes: string, modulePath?: string): CloneLaneState {
      checkActive();
      if (!options.read)
        failure(
          "EFFECT_UNDECLARED",
          "Lane path checks require the declared files:read effect",
        );
      laneChecks(path, lanes);
      if (stat(lanes) === null) return "missing";
      let target = laneTarget(path, lanes);
      const parts = modulePath?.split("/") ?? [];
      if (!parts.every(modulePart)) laneRefused();
      for (const part of parts) {
        target = join(target, part);
        const entry = stat(target);
        if (!entry) return "missing";
        if (!entry.isDirectory()) return "leftover";
      }
      const info = stat(target);
      if (info === null) return "missing";
      if (!info.isDirectory()) return "leftover";
      if (stat(join(target, ".git")) !== null) return "worktree";
      try {
        const dir = opendirSync(target, { bufferSize: 1 });
        try {
          return dir.readSync() === null ? "empty" : "leftover";
        } finally {
          dir.closeSync();
        }
      } catch {
        return "leftover";
      }
    },
    laneDiscard(
      path: string,
      lanes: string,
      entries: readonly string[],
    ): string | undefined {
      checkActive();
      if (!options.write)
        failure(
          "EFFECT_UNDECLARED",
          "Lane entry removal requires the declared files:write effect",
        );
      laneChecks(path, lanes);
      if (stat(lanes) === null) return undefined;
      const target = laneTarget(path, lanes);
      if (stat(target) === null) return undefined;
      let trash: string | undefined;
      for (const [index, entry] of entries.entries())
        try {
          const resolved = join(
            target,
            ...segmentsOf(entry.replace(/\/+$/, "")),
          );
          if (lstatSync(resolved).isSymbolicLink()) continue;
          const parent = relative(target, laneResolve(dirname(resolved)));
          if (
            parent !== "" &&
            (/^\.\.(?:[\\/]|$)/.test(parent) || isAbsolute(parent))
          )
            continue;
          trash ??= mkdtempSync(join(lanes, `.discard-${basename(target)}-`));
          renameSync(resolved, join(trash, `${index}-${basename(resolved)}`));
        } catch {
          continue;
        }
      return trash;
    },
    async laneSweep(
      path: string,
      lanes: string,
      milliseconds: number,
    ): Promise<string | undefined> {
      checkActive();
      if (!options.write)
        failure(
          "EFFECT_UNDECLARED",
          "Lane entry removal requires the declared files:write effect",
        );
      laneChecks(path, lanes);
      if (stat(lanes) === null || stat(path) === null) return undefined;
      if (milliseconds <= 0) return path;
      let cancel = () => {};
      const expired = new Promise<boolean>((resolve) => {
        cancel = (hooks.sweepTimer ?? laneSweepTimer)(
          () => resolve(false),
          milliseconds,
        );
      });
      let done: boolean;
      try {
        done = await Promise.race([
          rm(path, { recursive: true, force: true }).then(
            () => true,
            () => true,
          ),
          expired,
        ]);
      } finally {
        cancel();
      }
      return done && stat(path) === null ? undefined : path;
    },
    list(
      path: string,
      maxEntries: number,
      area: CloneFileArea = "project",
    ): readonly string[] {
      checkActive();
      if (!options.read)
        failure(
          "EFFECT_UNDECLARED",
          "Clone directory listing requires the declared files:read effect",
        );
      const cap = boundedLimit(maxEntries, 1024);
      if (roots[area] === undefined)
        failure("INPUT_INVALID", "Unknown clone file area");
      const target =
        path === "."
          ? validateRoot(roots[area])
          : targetFor(area, path, false, true);
      directory(target);
      const dir = opendirSync(target, { bufferSize: 1 });
      try {
        const names: string[] = [];
        for (;;) {
          checkActive();
          const entry = dir.readSync();
          if (entry === null) break;
          if (names.length === cap)
            failure(
              "LIMIT_EXCEEDED",
              "Clone directory exceeds the declared entry limit",
            );
          names.push(entry.name);
        }
        if (path === ".") validateRoot(roots[area]);
        else directory(targetFor(area, path, false, true));
        checkActive();
        return names.sort();
      } finally {
        dir.closeSync();
      }
    },
    lock: acquire,
  });
  return {
    service,
    close(): void {
      closed = true;
      releaseAll([...locks], [...recoverable, ...pendingCleanup]);
    },
    replaceKeepingMode: (path, text, expected) =>
      mutation("project", path, { expected }, text, false, true),
    create: (path, bytes) =>
      mutation("project", path, { expected: null }, bytes),
    readBytes(path: string, maxBytes: number): Uint8Array | undefined {
      checkActive();
      if (!options.read)
        failure(
          "EFFECT_UNDECLARED",
          "Clone file reads require the declared files:read effect",
        );
      return readBytes("project", path, maxBytes);
    },
  };
}

export function createCloneFiles(
  options: CloneFilesOptions,
  hooks?: CloneFilesTestHooks,
): CloneFilesService {
  return createCloneFilesAccess(options, hooks).service;
}

export function addMissingLine(root: string, path: string, line: string): void {
  const access = createCloneFilesAccess({
    projectRoot: root,
    gitDirectory: root,
    commonDirectory: root,
    read: true,
    write: true,
    signal: new AbortController().signal,
  });
  const before = access.service.read(path, MAX_BYTES) ?? null;
  if (before?.split(/\r?\n/).includes(line)) return;
  const gap = !before || before.endsWith("\n") ? "" : "\n";
  access.replaceKeepingMode(path, `${before ?? ""}${gap}${line}\n`, before);
}

export function createCloneFilesLease(
  options: CloneFilesOptions,
): CloneFilesLease {
  const access = createCloneFilesAccess(options);
  return { service: access.service, close: access.close };
}

export function openProjectFileBytes(
  options: CloneFilesOptions,
  privateFolders: readonly string[],
): ProjectFileBytes {
  const access = createCloneFilesAccess(options, {}, MAX_PROJECT_FILE_BYTES);
  const folders = [
    options.gitDirectory,
    options.commonDirectory,
    ...privateFolders,
  ].flatMap((folder) => stat(folder) ?? []);
  const admit = (path: string): string => {
    const segments = segmentsOf(path);
    const reserved = segments.some((segment, index) => {
      if (/^\.(?:git|forge)$/i.test(segment)) return true;
      const parent = join(access.service.root, ...segments.slice(0, index + 1));
      const info = attempt(() => stat(parent));
      return !!info && folders.some((folder) => sameFile(folder, info));
    });
    if (reserved)
      failure("INPUT_INVALID", "Git and Forge folders are not project files");
    return path;
  };
  return {
    read: (path, maxBytes) => access.readBytes(admit(path), maxBytes),
    create: (path, bytes) => access.create(admit(path), bytes),
  };
}

export function trackedFileIdentities(
  options: CloneFilesOptions,
  paths: readonly string[],
): Record<string, string> {
  if (!options.read)
    failure("EFFECT_UNDECLARED", "File identities require files:read");
  return Object.fromEntries(
    paths.map((path) => {
      active(options);
      if (path.includes("\uFFFD") || path.split("/").includes(".."))
        failure("INPUT_CONFLICT", "Cannot resolve tracked Git path");
      let stat;
      try {
        stat = lstatSync(join(options.projectRoot, path), {
          bigint: true,
          throwIfNoEntry: false,
        });
      } catch (error) {
        if ((error as { code?: unknown }).code !== "ENOTDIR") throw error;
      }
      if (!stat) return [path, "missing"];
      if (stat.isDirectory()) return [path, "directory"];
      return [path, `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}`];
    }),
  );
}

/** The ordered paths and missing markers are framed separately from exact file bytes. */
export function digestCloneFiles(
  options: CloneFilesOptions,
  paths: readonly string[],
  maxTotalBytes: number,
): string {
  active(options);
  if (!options.read)
    failure(
      "EFFECT_UNDECLARED",
      "Clone file digests require the declared files:read effect",
    );
  if (paths.length > 1024)
    failure(
      "LIMIT_EXCEEDED",
      "Clone snapshot exceeds the 1024 selected-path safety ceiling",
    );
  boundedLimit(maxTotalBytes, MAX_BYTES * 1024);
  const seen = new Set<string>();
  for (const path of paths) {
    segmentsOf(path);
    const identity = process.platform === "win32" ? path.toLowerCase() : path;
    if (seen.has(identity))
      failure("INPUT_INVALID", "Clone snapshot paths must be unique");
    seen.add(identity);
  }
  const access = createCloneFilesAccess(options);
  const hash = createHash("sha256").update("forge.clone-files/v1\0");
  let remaining = maxTotalBytes;
  for (const path of paths) {
    const bytes = access.readBytes(
      path,
      Math.min(remaining, options.maxBytes ?? MAX_BYTES),
    );
    hash.update(JSON.stringify([path, bytes?.byteLength ?? null]));
    hash.update("\0");
    if (bytes !== undefined) {
      hash.update(bytes);
      remaining -= bytes.byteLength;
    }
  }
  active(options);
  return hash.digest("hex");
}
