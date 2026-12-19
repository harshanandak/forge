import { parseUntrustedJson } from "../contract/untrusted.ts";
import type {
  SyncSocket,
  SyncSocketClose,
  SyncSocketFactoryPort,
} from "../ports/sync-socket.ts";

export interface SyncSocketChange {
  readonly epoch: string;
  readonly head: number;
  readonly issues: readonly string[];
}

export type SyncSocketReloginCause =
  "missing" | "revoked" | "expired" | "refused";
export type SyncSocketClientBugCause =
  "bad-frame" | "http-refusal" | "factory" | "seam" | "reselect" | "timer";
export type SyncSocketStop =
  | { readonly kind: "relogin"; readonly cause: SyncSocketReloginCause }
  | { readonly kind: "client-bug"; readonly cause: SyncSocketClientBugCause }
  | { readonly kind: "replaced" };

export interface SyncSocketHello {
  readonly epoch: string;
  readonly head: number;
}

export interface SyncSocketSubscription {
  readonly origin: string;
  readonly project: string;
  readonly credential: () => string | undefined | Promise<string | undefined>;
  readonly selected: () => boolean | Promise<boolean>;
  readonly hello?: () => SyncSocketHello | undefined;
  readonly onChanged: (change: SyncSocketChange) => void;
  readonly onResync?: () => void;
  readonly reselect: () => void | Promise<void>;
  readonly onStop: (stop: SyncSocketStop) => void;
}

export interface SyncSocketClient {
  dispose(): void;
}

export interface SyncSocketTimer {
  cancel(): void;
}
export interface SyncSocketTimers {
  set(callback: () => void, delayMs: number): SyncSocketTimer;
}
export interface SyncSocketClock {
  now(): number;
}
export interface SyncSocketBackoffOptions {
  readonly initialMs?: number;
  readonly maxMs?: number;
  readonly jitterRatio?: number;
  readonly stableMs?: number;
  readonly random?: () => number;
}
export interface SyncSocketHubOptions {
  readonly socketFactory: SyncSocketFactoryPort;
  readonly clock?: SyncSocketClock;
  readonly timers?: SyncSocketTimers;
  readonly backoff?: SyncSocketBackoffOptions;
}
export interface SyncSocketHub {
  acquire(input: SyncSocketSubscription): SyncSocketClient;
}

interface Subscriber {
  readonly input: SyncSocketSubscription;
  disposed: boolean;
}
interface Attempt {
  socket: SyncSocket | undefined;
  open: boolean;
  openedAt: number | undefined;
  closed: boolean;
  skipped: Set<Subscriber>;
  helloBaseline: SyncSocketHello | undefined;
  helloPending: boolean;
  helloMaxHead: number | undefined;
}
interface Entry {
  readonly url: string;
  readonly subscribers: Set<Subscriber>;
  attempt: Attempt | undefined;
  timer: SyncSocketTimer | undefined;
  restoring: boolean;
  failures: number;
  terminal: SyncSocketStop | undefined;
  position: SyncSocketHello | undefined;
  retryFrom: SyncSocketHello | undefined;
}
interface Backoff {
  readonly initialMs: number;
  readonly maxMs: number;
  readonly jitterRatio: number;
  readonly stableMs: number;
  readonly random: () => number;
}

const FRAME_BYTES = 4096;
const hostTimers: SyncSocketTimers = {
  set(callback, delayMs) {
    const timer = setTimeout(callback, delayMs);
    return { cancel: () => clearTimeout(timer) };
  },
};

function endpoint(origin: string, project: string): string {
  const url = new URL(`/p/${encodeURIComponent(project)}/sync`, origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

function backoff(input: SyncSocketBackoffOptions | undefined): Backoff {
  return {
    initialMs: input?.initialMs ?? 1000,
    maxMs: input?.maxMs ?? 30_000,
    jitterRatio: input?.jitterRatio ?? 0.2,
    stableMs: input?.stableMs ?? input?.maxMs ?? 30_000,
    random: input?.random ?? Math.random,
  };
}

function backoffDelay(failure: number, options: Backoff): number {
  const exponential =
    options.initialMs * 2 ** Math.min(Math.max(0, failure - 1), 30);
  const capped = Math.min(options.maxMs, exponential);
  const spread = capped * options.jitterRatio;
  const drawn = options.random();
  const unit = Number.isFinite(drawn) ? Math.min(1, Math.max(0, drawn)) : 0.5;
  return Math.max(1, Math.round(capped - spread + spread * unit));
}

const object = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

function frameText(data: unknown): string | undefined {
  if (typeof data !== "string" || data.length > FRAME_BYTES) return undefined;
  return new TextEncoder().encode(data).byteLength <= FRAME_BYTES
    ? data
    : undefined;
}

type SyncInbound =
  | { readonly kind: "changed"; readonly change: SyncSocketChange }
  | {
      readonly kind: "ok" | "resync";
      readonly epoch: string;
      readonly head: number;
    };

function syncInboundFrame(data: unknown): SyncInbound | undefined {
  const text = frameText(data);
  if (text === undefined) return undefined;
  const parsed = parseUntrustedJson(text, {
    maxBytes: FRAME_BYTES,
    maxDepth: 8,
    maxNodes: 256,
    maxStringLength: 1024,
  });
  if (!parsed.ok) return undefined;
  const frame = object(parsed.value);
  if (
    frame?.type !== "changed" &&
    frame?.type !== "ok" &&
    frame?.type !== "resync"
  )
    return undefined;
  if (
    typeof frame.epoch !== "string" ||
    frame.epoch === "" ||
    frame.epoch.length > 256 ||
    typeof frame.head !== "number" ||
    !Number.isSafeInteger(frame.head) ||
    frame.head < 0
  )
    return undefined;
  if (frame.type !== "changed")
    return { kind: frame.type, epoch: frame.epoch, head: frame.head };
  if (!Array.isArray(frame.issues)) return undefined;
  const issues: string[] = [];
  for (const issue of frame.issues) {
    if (typeof issue !== "string" || issue === "") return undefined;
    issues.push(issue);
  }
  return {
    kind: "changed",
    change: { epoch: frame.epoch, head: frame.head, issues },
  };
}

function validHello(value: SyncSocketHello | undefined): SyncSocketHello {
  if (
    value !== undefined &&
    typeof value.epoch === "string" &&
    value.epoch.length <= 256 &&
    typeof value.head === "number" &&
    Number.isSafeInteger(value.head) &&
    value.head >= 0 &&
    (value.epoch !== "" || value.head === 0)
  )
    return value;
  return { epoch: "", head: 0 };
}

function closeOutcome(
  close: SyncSocketClose,
): "reconnect" | "restored" | SyncSocketStop {
  const refusal = close.refusal;
  if (refusal !== undefined) {
    if (
      refusal.status === 401 ||
      refusal.status === 403 ||
      refusal.code?.startsWith("AUTH_") === true
    )
      return { kind: "relogin", cause: "refused" };
    if (refusal.status === 409 || refusal.code === "INPUT_CONFLICT")
      return "restored";
    if (
      refusal.status === 400 ||
      refusal.status === 405 ||
      refusal.code === "INPUT_INVALID"
    )
      return { kind: "client-bug", cause: "http-refusal" };
    return "reconnect";
  }
  if (close.code === 4401) return { kind: "relogin", cause: "revoked" };
  if (close.code === 4403) return { kind: "relogin", cause: "expired" };
  if (close.code === 4409) return { kind: "replaced" };
  if (close.code === 4410) return "restored";
  if (close.code === 4400) return { kind: "client-bug", cause: "bad-frame" };
  return "reconnect";
}

export function createSyncSocketHub(
  options: SyncSocketHubOptions,
): SyncSocketHub {
  const timers = options.timers ?? hostTimers;
  const clock = options.clock ?? { now: () => Date.now() };
  const backoffOptions = backoff(options.backoff);
  const entries = new Map<string, Entry>();
  const primary = (entry: Entry): Subscriber | undefined =>
    [...entry.subscribers].find((subscriber) => !subscriber.disposed);
  const subscribed = (entry: Entry, subscriber: Subscriber): boolean =>
    entry.subscribers.has(subscriber) && !subscriber.disposed;
  const current = (entry: Entry, attempt: Attempt): boolean =>
    entry.attempt === attempt &&
    entry.terminal === undefined &&
    entry.subscribers.size > 0;
  const cancelTimer = (entry: Entry) => {
    entry.timer?.cancel();
    entry.timer = undefined;
  };
  const closeSocket = (socket: SyncSocket | undefined) => {
    try {
      socket?.close();
    } catch {
      return;
    }
  };
  const finishAttempt = (entry: Entry, attempt: Attempt) => {
    if (entry.attempt === attempt) entry.attempt = undefined;
  };
  const emitStop = (subscriber: Subscriber, stop: SyncSocketStop) => {
    try {
      subscriber.input.onStop(stop);
    } catch {
      return;
    }
  };
  const stop = (entry: Entry, outcome: SyncSocketStop) => {
    if (entry.terminal !== undefined) return;
    entry.terminal = outcome;
    entry.restoring = false;
    cancelTimer(entry);
    const attempt = entry.attempt;
    entry.attempt = undefined;
    if (attempt !== undefined && !attempt.closed) closeSocket(attempt.socket);
    for (const subscriber of [...entry.subscribers])
      if (!subscriber.disposed) emitStop(subscriber, outcome);
  };
  const schedule = (entry: Entry) => {
    if (entry.terminal !== undefined || entry.subscribers.size === 0) return;
    cancelTimer(entry);
    entry.failures = Math.min(entry.failures + 1, 1024);
    try {
      const timer = timers.set(
        () => {
          if (entry.timer !== timer) return;
          entry.timer = undefined;
          connect(entry);
        },
        backoffDelay(entry.failures, backoffOptions),
      );
      entry.timer = timer;
    } catch {
      stop(entry, { kind: "client-bug", cause: "timer" });
    }
  };
  const restore = (entry: Entry) => {
    const subscriber = primary(entry);
    if (subscriber === undefined || entry.terminal !== undefined) return;
    entry.restoring = true;
    let delegated = false;
    void Promise.resolve()
      .then(() => {
        if (entry.terminal !== undefined) return undefined;
        if (!subscribed(entry, subscriber)) {
          delegated = true;
          entry.restoring = false;
          restore(entry);
          return undefined;
        }
        return subscriber.input.reselect();
      })
      .then(
        () => {
          if (delegated) return;
          entry.restoring = false;
          if (entry.terminal === undefined && entry.subscribers.size > 0) {
            if (!subscribed(entry, subscriber)) {
              restore(entry);
              return;
            }
            schedule(entry);
          }
        },
        () => {
          entry.restoring = false;
          if (entry.terminal === undefined && entry.subscribers.size > 0) {
            if (!subscribed(entry, subscriber)) {
              restore(entry);
              return;
            }
            stop(entry, { kind: "client-bug", cause: "reselect" });
          }
        },
      );
  };
  const stableClose = (attempt: Attempt): boolean => {
    if (attempt.openedAt === undefined) return false;
    try {
      return clock.now() - attempt.openedAt >= backoffOptions.stableMs;
    } catch {
      return false;
    }
  };
  const closeAttempt = (
    entry: Entry,
    attempt: Attempt,
    close: SyncSocketClose,
  ) => {
    if (!current(entry, attempt) || attempt.closed) return;
    attempt.closed = true;
    finishAttempt(entry, attempt);
    const outcome = closeOutcome(close);
    if (outcome === "restored") {
      entry.position = undefined;
      entry.retryFrom = undefined;
    }
    if (outcome === "restored" || outcome === "reconnect") {
      if (stableClose(attempt)) entry.failures = 0;
      if (outcome === "restored") restore(entry);
      else schedule(entry);
    } else stop(entry, outcome);
  };
  const reconnect = (entry: Entry, attempt: Attempt) => {
    if (!current(entry, attempt)) return;
    closeAttempt(entry, attempt, { code: 1006, reason: "" });
    closeSocket(attempt.socket);
  };
  const sendHello = (entry: Entry, attempt: Attempt) => {
    if (attempt.socket === undefined) return;
    let hello: SyncSocketHello | undefined;
    let conflictingEpochs = false;
    for (const subscriber of [...entry.subscribers]) {
      if (
        subscriber.disposed ||
        attempt.skipped.has(subscriber) ||
        subscriber.input.hello === undefined
      )
        continue;
      try {
        const value = subscriber.input.hello();
        if (value === undefined) continue;
        const candidate = validHello(value);
        if (!hello || hello.epoch === "") hello = candidate;
        else if (candidate.epoch !== "") {
          if (candidate.epoch !== hello.epoch) conflictingEpochs = true;
          else if (candidate.head < hello.head) hello = candidate;
        }
      } catch {
        continue;
      }
    }
    const position = validHello(
      entry.retryFrom ??
        (conflictingEpochs ? undefined : (hello ?? entry.position)),
    );
    attempt.helloBaseline =
      position.epoch === "" && position.head === 0 ? undefined : position;
    attempt.helloPending = true;
    attempt.helloMaxHead = undefined;
    try {
      attempt.socket?.send(
        JSON.stringify({
          type: "hello",
          epoch: position.epoch,
          head: position.head,
        }),
      );
    } catch {
      reconnect(entry, attempt);
    }
  };
  const stalePosition = (entry: Entry, epoch: string, head: number): boolean =>
    entry.position !== undefined &&
    entry.position.epoch === epoch &&
    head <= entry.position.head;
  const emitFrame = (entry: Entry, attempt: Attempt, data: unknown) => {
    if (!current(entry, attempt) || attempt.closed || !attempt.open) return;
    const inbound = syncInboundFrame(data);
    if (inbound === undefined) return;
    const baseline = attempt.helloPending ? attempt.helloBaseline : undefined;
    const applyPosition = (epoch: string, head: number) => {
      entry.position =
        entry.position?.epoch === epoch
          ? { epoch, head: Math.max(entry.position.head, head) }
          : { epoch, head };
    };
    const settleHello = (
      epoch: string,
      head: number,
      kind: "changed" | "ok" | "resync",
    ) => {
      if (baseline === undefined) return;
      if (epoch !== baseline.epoch) {
        attempt.helloPending = false;
        attempt.helloBaseline = undefined;
        attempt.helloMaxHead = undefined;
        return;
      }
      if (
        kind === "ok" ||
        kind === "resync" ||
        (attempt.helloMaxHead !== undefined && head <= attempt.helloMaxHead)
      ) {
        attempt.helloPending = false;
        attempt.helloBaseline = undefined;
        attempt.helloMaxHead = undefined;
        return;
      }
      attempt.helloMaxHead = Math.max(attempt.helloMaxHead ?? head, head);
    };
    if (inbound.kind === "changed") {
      const { change } = inbound;
      const active = baseline !== undefined && change.epoch === baseline.epoch;
      if (
        !active &&
        entry.position !== undefined &&
        change.epoch !== entry.position.epoch
      )
        return;
      if (
        active
          ? change.head <= baseline.head
          : stalePosition(entry, change.epoch, change.head)
      )
        return;
    } else if (baseline === undefined && attempt.helloPending) {
      if (
        entry.position?.epoch === inbound.epoch &&
        inbound.head < entry.position.head
      )
        return;
    } else {
      const active = baseline !== undefined && inbound.epoch === baseline.epoch;
      if (
        active
          ? inbound.head < baseline.head ||
            (inbound.head === baseline.head && inbound.kind !== "ok")
          : stalePosition(entry, inbound.epoch, inbound.head)
      )
        return;
    }
    const { epoch, head } =
      inbound.kind === "changed" ? inbound.change : inbound;
    if (inbound.kind !== "ok") {
      let failed = false;
      for (const subscriber of [...entry.subscribers]) {
        if (subscriber.disposed) continue;
        try {
          if (inbound.kind === "changed")
            subscriber.input.onChanged(inbound.change);
          else subscriber.input.onResync?.();
        } catch {
          failed = true;
        }
      }
      if (!current(entry, attempt)) return;
      if (failed) {
        const replayHello =
          attempt.helloPending && stalePosition(entry, epoch, head);
        if (replayHello) entry.position = baseline;
        entry.retryFrom = validHello(entry.position ?? baseline);
        reconnect(entry, attempt);
        return;
      }
    }
    if (baseline === undefined && inbound.kind !== "changed")
      attempt.helloPending = false;
    entry.retryFrom = undefined;
    settleHello(epoch, head, inbound.kind);
    applyPosition(epoch, head);
  };
  const connect = (entry: Entry) => {
    if (
      entry.terminal !== undefined ||
      entry.restoring ||
      entry.attempt !== undefined ||
      entry.timer !== undefined ||
      entry.subscribers.size === 0
    )
      return;
    const attempt: Attempt = {
      socket: undefined,
      open: false,
      openedAt: undefined,
      closed: false,
      skipped: new Set(),
      helloBaseline: undefined,
      helloPending: false,
      helloMaxHead: undefined,
    };
    entry.attempt = attempt;
    void connectAttempt(entry, attempt);
  };

  async function connectAttempt(entry: Entry, attempt: Attempt) {
    const subscriber = [...entry.subscribers].find(
      (candidate) => !candidate.disposed && !attempt.skipped.has(candidate),
    );
    if (subscriber === undefined) {
      finishAttempt(entry, attempt);
      return;
    }
    let bearer: string;
    try {
      const selected = await subscriber.input.selected();
      if (!current(entry, attempt)) return;
      if (!subscribed(entry, subscriber)) {
        finishAttempt(entry, attempt);
        connect(entry);
        return;
      }
      if (!selected) {
        attempt.skipped.add(subscriber);
        void connectAttempt(entry, attempt);
        return;
      }
      const credential = await subscriber.input.credential();
      if (!current(entry, attempt)) return;
      if (!subscribed(entry, subscriber)) {
        finishAttempt(entry, attempt);
        connect(entry);
        return;
      }
      const stillSelected = await subscriber.input.selected();
      if (!current(entry, attempt)) return;
      if (!subscribed(entry, subscriber)) {
        finishAttempt(entry, attempt);
        connect(entry);
        return;
      }
      if (!stillSelected) {
        attempt.skipped.add(subscriber);
        void connectAttempt(entry, attempt);
        return;
      }
      if (credential === undefined || credential === "") {
        finishAttempt(entry, attempt);
        stop(entry, { kind: "relogin", cause: "missing" });
        return;
      }
      bearer = credential;
    } catch {
      if (!current(entry, attempt)) return;
      finishAttempt(entry, attempt);
      if (subscribed(entry, subscriber))
        stop(entry, { kind: "client-bug", cause: "seam" });
      else connect(entry);
      return;
    }
    try {
      const socket = options.socketFactory.open({
        url: entry.url,
        bearer,
        events: {
          open: () => {
            if (!current(entry, attempt) || attempt.closed) return;
            attempt.open = true;
            try {
              const now = clock.now();
              attempt.openedAt = Number.isFinite(now) ? now : undefined;
            } catch {
              attempt.openedAt = undefined;
            }
            sendHello(entry, attempt);
          },
          frame: (data) => emitFrame(entry, attempt, data),
          close: (close) => closeAttempt(entry, attempt, close),
        },
      });
      if (!current(entry, attempt)) {
        closeSocket(socket);
        return;
      }
      if (!subscribed(entry, subscriber)) {
        closeSocket(socket);
        finishAttempt(entry, attempt);
        connect(entry);
        return;
      }
      attempt.socket = socket;
      if (attempt.open) sendHello(entry, attempt);
    } catch {
      if (!current(entry, attempt)) return;
      finishAttempt(entry, attempt);
      if (subscribed(entry, subscriber))
        stop(entry, { kind: "client-bug", cause: "factory" });
      else connect(entry);
    }
  }

  const shutdown = (entry: Entry) => {
    cancelTimer(entry);
    const attempt = entry.attempt;
    entry.attempt = undefined;
    entry.restoring = false;
    if (attempt !== undefined) closeSocket(attempt.socket);
  };

  return {
    acquire(input) {
      const url = endpoint(input.origin, input.project);
      const key = url;
      let entry = entries.get(key);
      if (entry === undefined) {
        entry = {
          url,
          subscribers: new Set(),
          attempt: undefined,
          timer: undefined,
          restoring: false,
          failures: 0,
          terminal: undefined,
          position: undefined,
          retryFrom: undefined,
        };
        entries.set(key, entry);
      }
      const subscriber: Subscriber = { input, disposed: false };
      entry.subscribers.add(subscriber);
      if (entry.terminal === undefined) connect(entry);
      else emitStop(subscriber, entry.terminal);
      return {
        dispose() {
          if (subscriber.disposed) return;
          subscriber.disposed = true;
          entry.subscribers.delete(subscriber);
          if (entry.subscribers.size > 0) {
            if (
              entry.terminal === undefined &&
              entry.attempt === undefined &&
              entry.timer === undefined &&
              !entry.restoring
            )
              connect(entry);
            return;
          }
          entries.delete(key);
          shutdown(entry);
        },
      };
    },
  };
}
