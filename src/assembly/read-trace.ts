import { refuse } from "../core/trust/index.ts";
import { jsonEqual } from "../contract/schema.ts";
import type { StateOwner } from "../core/state/index.ts";
import type { HistoryOptions, RangeOptions } from "../ports/state.ts";

export const READ_TRACE_MISS = "READ_TRACE_MISS";
const MAX_TRACE_ENTRIES = 64;
const MAX_TRACE_BYTES = 1_048_576;
const MAX_RECORDED_CALLS = 128;

export interface ReadTraceDiagnostics {
  attached: number;
  validations: number;
  hits: number;
  fills: number;
  records: number;
  drops: number;
  bypassed: number;
  unsupported: number;
}
export const readTraceDiagnostics: ReadTraceDiagnostics = {
  attached: 0,
  validations: 0,
  hits: 0,
  fills: 0,
  records: 0,
  drops: 0,
  bypassed: 0,
  unsupported: 0,
};

export interface TraceReads {
  get(key: string): unknown;
  list(prefix?: string): unknown;
  count(prefix: string): unknown;
  maxNumber(prefix: string): unknown;
  listRange(options: RangeOptions): unknown;
  history(options: HistoryOptions): unknown;
  events(key?: string): unknown;
  lease(subject: string): unknown;
}
export type ReadTraceMethod = keyof TraceReads;
const RUN: {
  readonly [K in ReadTraceMethod]: (
    client: TraceReads,
    args: readonly unknown[],
  ) => unknown;
} = {
  get: (client, args) => client.get(args[0] as string),
  list: (client, args) => client.list(args[0] as string | undefined),
  count: (client, args) => client.count(args[0] as string),
  maxNumber: (client, args) => client.maxNumber(args[0] as string),
  listRange: (client, args) => client.listRange(args[0] as RangeOptions),
  history: (client, args) => client.history(args[0] as HistoryOptions),
  events: (client, args) => client.events(args[0] as string | undefined),
  lease: (client, args) => client.lease(args[0] as string),
};
const READ_METHODS = new Set(Object.keys(RUN));
const PURE_METHODS = new Set([
  "now",
  "formatComment",
  "heldGeneration",
  "holder",
]);

export interface RecordedCall {
  readonly method: ReadTraceMethod;
  readonly args: readonly unknown[];
}
interface StoredCall extends RecordedCall {
  readonly value: unknown;
}
export type TraceEntry =
  | {
      readonly filled: false;
      readonly calls: readonly RecordedCall[];
      readonly bytes: number;
    }
  | {
      readonly filled: true;
      readonly identity: string;
      readonly generation: bigint;
      readonly calls: readonly StoredCall[];
      readonly bytes: number;
    };

function canonical(value: unknown): string {
  const walk = (input: unknown): unknown =>
    Array.isArray(input)
      ? input.map(walk)
      : input !== null && typeof input === "object"
        ? Object.fromEntries(
            Object.entries(input)
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([name, entry]) => [name, walk(entry)]),
          )
        : input;
  return JSON.stringify(walk(value));
}
function measure(value: unknown): number {
  return canonical(value).length;
}
export function showReadTraceKey(parts: {
  readonly store: string;
  readonly namespace: string;
  readonly op: string;
  readonly declaredOp: string;
  readonly version: string;
  readonly visibility: unknown;
  readonly input: unknown;
}): string {
  return canonical(parts);
}

export interface ReadTraceStore {
  get(key: string): TraceEntry | undefined;
  put(key: string, entry: TraceEntry): void;
  drop(key: string): void;
  size(): number;
  unsupported(): boolean;
  markUnsupported(): void;
}
export function createReadTraceStore(
  maxEntries: number = MAX_TRACE_ENTRIES,
  maxBytes: number = MAX_TRACE_BYTES,
): ReadTraceStore {
  const entries = new Map<string, TraceEntry>();
  let bytes = 0;
  let unsupported = false;
  const drop = (key: string): void => {
    const entry = entries.get(key);
    if (entry !== undefined) bytes -= entry.bytes;
    entries.delete(key);
  };
  const evict = (): void => {
    while (entries.size > maxEntries || bytes > maxBytes) {
      const oldest = entries.keys().next();
      if (oldest.done) return;
      drop(oldest.value);
    }
  };
  return {
    get(key: string): TraceEntry | undefined {
      const entry = entries.get(key);
      if (entry !== undefined) {
        entries.delete(key);
        entries.set(key, entry);
      }
      return entry;
    },
    put(key: string, entry: TraceEntry): void {
      drop(key);
      if (entry.bytes > maxBytes) return;
      entries.set(key, entry);
      bytes += entry.bytes;
      evict();
    },
    drop,
    size(): number {
      return entries.size;
    },
    unsupported(): boolean {
      return unsupported;
    },
    markUnsupported(): void {
      unsupported = true;
      entries.clear();
      bytes = 0;
    },
  };
}
export interface ReadTraceSession<T> {
  readonly client: T;
  finish(): void;
}
export function attachReadTrace<T extends TraceReads>(
  store: ReadTraceStore,
  options: {
    readonly owner: StateOwner | undefined;
    readonly client: T;
    readonly key: string;
    readonly wal?: boolean;
  },
): ReadTraceSession<T> | undefined {
  const { owner, client, key } = options;
  if (
    owner === undefined ||
    options.wal === true ||
    store.unsupported() ||
    !owner.supportsSnapshots
  ) {
    if (owner !== undefined && !owner.supportsSnapshots) {
      store.markUnsupported();
      readTraceDiagnostics.unsupported++;
    } else readTraceDiagnostics.bypassed++;
    return undefined;
  }
  const entry = store.get(key);
  let replay: readonly StoredCall[] | undefined;
  let recording: RecordedCall[] | undefined;
  let poisoned = false;
  const evicted = (): void => {
    store.drop(key);
    readTraceDiagnostics.drops++;
  };
  const failed = (): void => {
    evicted();
    recording = [];
  };
  if (entry === undefined) {
    recording = [];
    readTraceDiagnostics.records++;
  } else if (entry.filled === false) {
    try {
      const snap = owner.readSnapshot(() =>
        entry.calls.map((call) => ({
          method: call.method,
          args: call.args,
          value: structuredClone(RUN[call.method](client, call.args)),
        })),
      );
      const calls = snap.value;
      store.put(key, {
        filled: true,
        identity: snap.identity,
        generation: snap.generation,
        calls,
        bytes: measure(calls),
      });
      readTraceDiagnostics.fills++;
      replay = calls;
    } catch {
      failed();
    }
  } else {
    readTraceDiagnostics.validations++;
    try {
      const snap = owner.readSnapshot(() => undefined);
      if (
        snap.identity === entry.identity &&
        snap.generation === entry.generation
      ) {
        readTraceDiagnostics.hits++;
        replay = entry.calls;
      } else failed();
    } catch {
      failed();
    }
  }
  let cursor = 0;
  const diverged = (): never =>
    refuse(
      READ_TRACE_MISS,
      "The recorded state reads diverged; the operation retries without the trace",
    );
  const serve = (
    method: ReadTraceMethod,
    args: readonly unknown[],
  ): unknown => {
    if (replay !== undefined) {
      const call = replay[cursor];
      if (
        call !== undefined &&
        call.method === method &&
        jsonEqual(call.args, args)
      ) {
        cursor++;
        return structuredClone(call.value);
      }
      evicted();
      return diverged();
    }
    if (recording !== undefined) {
      if (recording.length >= MAX_RECORDED_CALLS) poisoned = true;
      else
        try {
          recording.push({ method, args: structuredClone(args) });
        } catch {
          poisoned = true;
        }
    }
    return RUN[method](client, args);
  };
  const untracked = (
    call: (...args: readonly unknown[]) => unknown,
    args: readonly unknown[],
  ): unknown => {
    if (replay !== undefined) {
      evicted();
      return diverged();
    }
    poisoned = true;
    return call(...args);
  };
  const wrapped: Record<string, unknown> = {};
  for (const name of Object.keys(client)) {
    const value = (client as unknown as Record<string, unknown>)[name];
    if (typeof value !== "function") {
      wrapped[name] = value;
      continue;
    }
    if (READ_METHODS.has(name)) {
      const method = name as ReadTraceMethod;
      wrapped[name] = (...args: unknown[]) => serve(method, args);
    } else if (PURE_METHODS.has(name)) {
      wrapped[name] = value;
    } else {
      const call = value as (...args: readonly unknown[]) => unknown;
      wrapped[name] = (...args: unknown[]) => untracked(call, args);
    }
  }
  readTraceDiagnostics.attached++;
  return {
    client: Object.freeze(wrapped) as unknown as T,
    finish() {
      if (recording === undefined || poisoned || recording.length === 0) return;
      try {
        store.put(key, {
          filled: false,
          calls: recording,
          bytes: measure(recording),
        });
      } catch {
        store.drop(key);
      }
    },
  };
}
