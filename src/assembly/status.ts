import { existsSync } from "node:fs";
import { join } from "node:path";
import { ForgeFailure } from "../contract/failure.ts";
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
      transport?: string;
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
  err instanceof ForgeFailure
    ? err.error.message
    : err instanceof Error
      ? err.message
      : String(err);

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
  const hasStore = existsSync(join(host.stateRoot, ".forge", "state.sqlite"));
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
      if (!res.ok)
        blocks = {
          ready: false,
          pendingCount: 0,
          pending: [],
          error: res.error.message,
        };
      else {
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
        blocks = {
          ready: v?.ready === true,
          pendingCount: pending.length,
          pending,
        };
      }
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
