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
  readonly onLive?: (
    live: boolean,
    retry?: { state: "retrying"; delayMs: number },
  ) => void;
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
  replyDone: boolean;
  seen: (SyncSocketHello & { changed: boolean }) | undefined;
  live: boolean;
  awaitingPong: boolean;
  ping: SyncSocketTimer | undefined;
}
interface Entry {
  readonly url: string;
  readonly subscribers: Set<Subscriber>;
  attempt: Attempt | undefined;
  timer: SyncSocketTimer | undefined;
  restoring: boolean;
  failures: number;
  accepted: string | undefined;
  retries: number;
  deadline: SyncSocketTimer | undefined;
  terminal: SyncSocketStop | undefined;
  ack: SyncSocketHello | undefined;
}
interface Backoff {
  readonly initialMs: number;
  readonly maxMs: number;
  readonly jitterRatio: number;
  readonly stableMs: number;
  readonly random: () => number;
}

const INVALID_RETRIES = 3;
const INVALID_WINDOW_MS = 30_000;
const FRAME_BYTES = 4096;
const PING_INTERVAL_MS = 10_000;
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

type SyncInbound = { reply: boolean; last: boolean } & (
  | { readonly kind: "changed"; readonly change: SyncSocketChange }
  | {
      readonly kind: "ok" | "resync";
      readonly epoch: string;
      readonly head: number;
    }
);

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
  const markers = { reply: frame.reply === "hello", last: frame.last === true };
  if (frame.type !== "changed")
    return {
      ...markers,
      kind: frame.type,
      epoch: frame.epoch,
      head: frame.head,
    };
  if (!Array.isArray(frame.issues)) return undefined;
  const issues: string[] = [];
  for (const issue of frame.issues) {
    if (typeof issue !== "string" || issue === "") return undefined;
    issues.push(issue);
  }
  return {
    ...markers,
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
  const clearRefusal = (entry: Entry) => {
    entry.deadline?.cancel();
    entry.deadline = undefined;
    entry.retries = 0;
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
    clearRefusal(entry);
    const attempt = entry.attempt;
    entry.attempt = undefined;
    if (attempt !== undefined && !attempt.closed) closeSocket(attempt.socket);
    for (const subscriber of [...entry.subscribers])
      if (!subscriber.disposed) emitStop(subscriber, outcome);
  };
  const schedule = (entry: Entry, refused = false) => {
    if (entry.terminal !== undefined || entry.subscribers.size === 0) return;
    cancelTimer(entry);
    entry.failures = Math.min(entry.failures + 1, 1024);
    try {
      const delayMs = backoffDelay(entry.failures, backoffOptions);
      const timer = timers.set(() => {
        if (entry.timer !== timer) return;
        entry.timer = undefined;
        connect(entry);
      }, delayMs);
      entry.timer = timer;
      if (!refused) return;
      if (!entry.deadline) {
        const deadline = timers.set(() => {
          if (entry.deadline === deadline)
            stop(entry, { kind: "relogin", cause: "refused" });
        }, INVALID_WINDOW_MS);
        entry.deadline = deadline;
      }
      for (const subscriber of [...entry.subscribers]) {
        if (subscriber.disposed) continue;
        try {
          subscriber.input.onLive?.(false, { state: "retrying", delayMs });
        } catch {
          continue;
        }
      }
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
  const setLive = (entry: Entry, attempt: Attempt, live: boolean) => {
    if (attempt.live === live) return;
    attempt.live = live;
    for (const subscriber of [...entry.subscribers]) {
      if (subscriber.disposed) continue;
      try {
        subscriber.input.onLive?.(live);
      } catch {
        continue;
      }
    }
  };
  const cancelPing = (attempt: Attempt) => {
    attempt.ping?.cancel();
    attempt.ping = undefined;
  };
  const closeAttempt = (
    entry: Entry,
    attempt: Attempt,
    close: SyncSocketClose,
  ) => {
    if (!current(entry, attempt) || attempt.closed) return;
    attempt.closed = true;
    cancelPing(attempt);
    setLive(entry, attempt, false);
    finishAttempt(entry, attempt);
    if (
      !attempt.open &&
      entry.accepted !== undefined &&
      close.code !== 4401 &&
      close.code !== 4403 &&
      close.refusal?.status === 401 &&
      close.refusal.code === "AUTH_INVALID" &&
      entry.retries < INVALID_RETRIES
    ) {
      entry.retries++;
      schedule(entry, true);
      return;
    }
    const outcome = closeOutcome(close);
    if (outcome === "restored") {
      entry.ack = undefined;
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
  const schedulePing = (entry: Entry, attempt: Attempt) => {
    try {
      attempt.ping = timers.set(() => {
        if (!current(entry, attempt) || attempt.closed) return;
        if (attempt.awaitingPong) {
          reconnect(entry, attempt);
          return;
        }
        attempt.awaitingPong = true;
        try {
          attempt.socket?.send("ping");
        } catch {
          reconnect(entry, attempt);
          return;
        }
        schedulePing(entry, attempt);
      }, PING_INTERVAL_MS);
    } catch {
      reconnect(entry, attempt);
    }
  };
  const deliver = (
    entry: Entry,
    attempt: Attempt,
    send: (input: SyncSocketSubscription) => void,
  ): boolean => {
    let failed = false;
    for (const subscriber of [...entry.subscribers]) {
      if (subscriber.disposed) continue;
      try {
        send(subscriber.input);
      } catch {
        failed = true;
      }
    }
    if (!current(entry, attempt)) return false;
    if (failed) reconnect(entry, attempt);
    return !failed;
  };
  const sendHello = (entry: Entry, attempt: Attempt) => {
    if (attempt.socket === undefined) return;
    let hello = entry.ack;
    for (const subscriber of [...entry.subscribers]) {
      if (subscriber.disposed || attempt.skipped.has(subscriber)) continue;
      try {
        const value = subscriber.input.hello?.();
        if (value === undefined) continue;
        const candidate = validHello(value);
        if (hello === undefined) hello = candidate;
        else if (candidate.epoch !== hello.epoch)
          hello = { epoch: "", head: 0 };
        else if (candidate.head < hello.head) hello = candidate;
      } catch {
        continue;
      }
    }
    const position = validHello(hello);
    entry.ack = position;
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
  const emitFrame = (entry: Entry, attempt: Attempt, data: unknown) => {
    if (!current(entry, attempt) || attempt.closed || !attempt.open) return;
    attempt.awaitingPong = false;
    if (data === "pong") return;
    const unapplied = () => {
      if (attempt.live) deliver(entry, attempt, (input) => input.onResync?.());
    };
    const inbound = syncInboundFrame(data);
    if (inbound === undefined) return unapplied();
    const { epoch, head } =
      inbound.kind === "changed" ? inbound.change : inbound;
    const ack = entry.ack;
    if (!ack || (inbound.reply && attempt.replyDone)) return unapplied();
    const previous =
      inbound.reply || (ack.epoch && !attempt.replyDone)
        ? undefined
        : attempt.seen;
    const floor = previous ?? ack;
    if (inbound.kind === "changed") {
      if (floor.epoch && (floor.epoch !== epoch || head <= floor.head))
        return unapplied();
    } else if (floor.epoch === epoch) {
      if (
        head < floor.head ||
        (head === floor.head && !inbound.reply && !previous?.changed)
      )
        return unapplied();
    }
    if (
      inbound.kind !== "ok" &&
      !deliver(entry, attempt, (input) => {
        if (inbound.kind === "changed") input.onChanged(inbound.change);
        else input.onResync?.();
      })
    )
      return;
    if (inbound.reply) {
      if (!inbound.last) return;
      attempt.replyDone = true;
      attempt.seen = undefined;
    } else if (!attempt.replyDone) {
      attempt.seen = { epoch, head, changed: inbound.kind === "changed" };
    }
    if (attempt.replyDone) entry.ack = { epoch, head };
    if (
      inbound.reply &&
      [...entry.subscribers].some(({ input }) => input.onLive !== undefined)
    ) {
      setLive(entry, attempt, true);
      schedulePing(entry, attempt);
    }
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
      replyDone: false,
      seen: undefined,
      live: false,
      awaitingPong: false,
      ping: undefined,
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
      if (entry.accepted !== bearer) {
        entry.accepted = undefined;
        clearRefusal(entry);
      }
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
            entry.accepted = bearer;
            clearRefusal(entry);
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
    clearRefusal(entry);
    const attempt = entry.attempt;
    entry.attempt = undefined;
    entry.restoring = false;
    if (attempt !== undefined) {
      cancelPing(attempt);
      closeSocket(attempt.socket);
    }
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
          accepted: undefined,
          retries: 0,
          deadline: undefined,
          terminal: undefined,
          ack: undefined,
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
