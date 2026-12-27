import { createHash } from "node:crypto";
import { entryKind } from "../adapters/fs/index.ts";
import { ForgeFailure } from "../contract/failure.ts";
import { redactDiagnosticPaths } from "../contract/rooted-paths.ts";
import type { ResultEnvelope } from "../generated/types.ts";
import {
  projectManifestExists,
  readProjectManifest,
} from "./project-manifest.ts";

export interface StatusSnapshot {
  initialized: {
    manifest: boolean;
    config: boolean;
    projectId?: string;
    name?: string;
    error?: string;
  };
  config: {
    valid: boolean;
    problemCount: number;
    enabledBlocks: readonly string[];
  };
  storage: {
    mode: "local" | "cloud" | "uninitialized";
    error?: string;
    remote?: {
      status: string;
      origin?: string;
      project?: string;
      error?: string;
    };
  };
  blocks: {
    ready: boolean;
    pendingCount: number;
    pending: readonly { name: string; status: string }[];
    error?: string;
  };
}
export interface StatusHost {
  manifestRoot: string;
  stateRoot: string;
  readConfig(): {
    configured: boolean;
    valid: boolean;
    problems: readonly string[];
    instances: readonly {
      name: string;
      enabled: boolean;
      source: object;
    }[];
  };
  cloudBinding():
    { kind: "unbound" } | { kind: "bound"; origin: string; project: string };
  reconcile(signal: AbortSignal): Promise<ResultEnvelope>;
  checkLocalStore(signal: AbortSignal): Promise<void>;
}

const asObj = (v: unknown) =>
  v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
const errorMessage = (err: unknown): string =>
  redactDiagnosticPaths(
    err instanceof ForgeFailure
      ? err.error.message
      : err instanceof Error
        ? err.message
        : String(err),
  );

export async function readStatusSnapshot(
  host: StatusHost,
  signal: AbortSignal,
): Promise<StatusSnapshot> {
  let manifestPresent = false;
  let manifest: { id: string; name?: string } | undefined;
  let manifestError: string | undefined;
  try {
    manifestPresent = projectManifestExists(host.manifestRoot);
    if (manifestPresent) manifest = readProjectManifest(host.manifestRoot);
  } catch (err) {
    manifestError = errorMessage(err);
  }
  const show = host.readConfig();
  const hasStore = entryKind(host.stateRoot, ".forge/state.sqlite") === "file";
  let storage: StatusSnapshot["storage"] = {
    mode: hasStore ? "local" : "uninitialized",
  };
  try {
    const b = host.cloudBinding();
    if (b.kind === "bound")
      storage = {
        mode: "cloud",
        remote: { status: "bound", origin: b.origin, project: b.project },
      };
  } catch (err) {
    storage = {
      mode: "uninitialized",
      remote: { status: "error", error: errorMessage(err) },
    };
  }
  if (storage.mode === "local" && hasStore) {
    try {
      await host.checkLocalStore(signal);
    } catch (err) {
      storage = { mode: "local", error: errorMessage(err) };
    }
  }
  let blocks: StatusSnapshot["blocks"] = {
    ready: show.valid,
    pendingCount: 0,
    pending: [],
  };
  if (show.configured && show.valid) {
    try {
      const res = await host.reconcile(signal);
      const v = asObj(res.result);
      const rows = Array.isArray(v?.blocks) ? v.blocks : [];
      const pending = rows.flatMap((x) => {
        const r = asObj(x);
        return typeof r?.instance === "string" &&
          typeof r?.status === "string" &&
          r.status !== "ready"
          ? [{ name: r.instance, status: r.status }]
          : [];
      });
      blocks =
        !res.ok &&
        (res.error.code !== "BLOCKS_NOT_READY" || pending.length === 0)
          ? {
              ready: false,
              pendingCount: 0,
              pending: [],
              error: redactDiagnosticPaths(res.error.message),
            }
          : {
              ready: res.ok && v?.ready === true,
              pendingCount: pending.length,
              pending,
            };
    } catch (err) {
      blocks = {
        ready: false,
        pendingCount: 0,
        pending: [],
        error: errorMessage(err),
      };
    }
  }
  return {
    initialized: {
      manifest: manifestPresent,
      config: show.configured,
      ...(manifest?.id ? { projectId: manifest.id } : {}),
      ...(manifest?.name ? { name: manifest.name } : {}),
      ...(manifestError ? { error: manifestError } : {}),
    },
    config: {
      valid: show.valid,
      problemCount: show.problems.length,
      enabledBlocks: show.instances
        .filter((i) => i.enabled)
        .map((i) => i.name)
        .sort(),
    },
    storage,
    blocks,
  };
}

export interface WatchOptions {
  intervalMs?: number;
  maxTicks?: number;
  signal?: AbortSignal;
  listenSignals?: boolean;
  emit: (snap: StatusSnapshot) => void;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

const sortKeys = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(sortKeys)
    : asObj(v)
      ? Object.fromEntries(
          Object.keys(v as object)
            .sort()
            .map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]),
        )
      : v;

export const snapshotDigest = (snap: StatusSnapshot): string =>
  createHash("sha256")
    .update(JSON.stringify(sortKeys(snap)))
    .digest("hex");

const waitOrAbort = (ms: number, signal: AbortSignal): Promise<void> =>
  signal.aborted
    ? Promise.resolve()
    : new Promise<void>((res) => {
        const done = () => {
          clearTimeout(t);
          signal.removeEventListener("abort", done);
          res();
        };
        const t = setTimeout(done, ms);
        signal.addEventListener("abort", done, { once: true });
      });

export async function watchStatus(
  read: (signal: AbortSignal) => Promise<StatusSnapshot>,
  opts: WatchOptions,
): Promise<StatusSnapshot> {
  const ctrl = new AbortController();
  const stop = () => ctrl.abort();
  const listen = opts.listenSignals !== false;
  if (opts.signal?.aborted) stop();
  else opts.signal?.addEventListener("abort", stop, { once: true });
  if (listen) {
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  }
  try {
    let last: string | undefined;
    for (let ticks = 1; ; ticks += 1) {
      const snap = await read(ctrl.signal);
      const digest = snapshotDigest(snap);
      if (digest !== last) {
        last = digest;
        opts.emit(snap);
      }
      if (
        ctrl.signal.aborted ||
        (opts.maxTicks !== undefined && ticks >= opts.maxTicks)
      )
        return snap;
      await (opts.sleep ?? waitOrAbort)(opts.intervalMs ?? 2000, ctrl.signal);
      if (ctrl.signal.aborted) return snap;
    }
  } finally {
    opts.signal?.removeEventListener("abort", stop);
    if (listen) {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
    }
  }
}
