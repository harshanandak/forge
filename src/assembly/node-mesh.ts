import { KeyObject, randomBytes, verify } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  priorities,
  meshTranscript,
  type MeshChannel,
  type MeshTarget,
  type TransportAdapter,
} from "../ports/node-mesh.ts";
import type {
  ProcessPort,
  ProcessResult,
  SpawnOptions,
} from "../ports/process.ts";
import { ForgeFailure } from "../contract/failure.ts";
import { clampMs } from "./mesh-session.ts";

export type MeshRoute<C extends MeshChannel = MeshChannel> =
  TransportAdapter<C> & { stop?: () => Promise<boolean>; connectMs?: number };
export interface StopOptions {
  teardownMs?: number;
  onCloseError?: (error: Error) => void;
}
export interface HelperRuns {
  run: (
    binary: Parameters<ProcessPort["run"]>[0],
    args: readonly string[],
    options: SpawnOptions & { signal: AbortSignal },
  ) => { result: Promise<ProcessResult>; stop: () => Promise<boolean> };
  stop: () => Promise<boolean>;
}
const forcedStopMs = 3000;
const defaultStepMs = 1500;
const neverStarted: ReadonlySet<unknown> = new Set([
  "SPAWN_FAILED",
  "INVALID_OPTIONS",
  "UNSAFE_ARGUMENT",
  "CONTAINMENT_UNAVAILABLE",
  "PROCESS_LIMIT_EXCEEDED",
]);
export function helperRuns(
  process: ProcessPort,
  label: string,
  { teardownMs = forcedStopMs, onCloseError }: StopOptions,
): HelperRuns {
  const live = new Set<() => Promise<boolean>>();
  const run: HelperRuns["run"] = (binary, args, options) => {
    const control = new AbortController();
    const signal = AbortSignal.any([options.signal, control.signal]);
    const result = process.run(binary, args, { ...options, signal });
    const ended = result.then(
      ({ supervision }) => supervision?.confirmed !== false,
      (reason: { code?: unknown } | undefined) =>
        neverStarted.has(reason?.code),
    );
    let verdict: Promise<boolean> | undefined;
    async function confirm() {
      control.abort();
      const timer = new AbortController();
      const late = delay(clampMs(teardownMs), false, { signal: timer.signal });
      const confirmed = await Promise.race([ended, late]);
      timer.abort();
      if (!confirmed)
        onCloseError?.(new Error(label + " teardown unconfirmed"));
      return confirmed;
    }
    const stop = () => (verdict ??= confirm());
    live.add(stop);
    void ended.then((confirmed) => confirmed && live.delete(stop));
    return { result, stop };
  };
  async function stop() {
    const stopped = await Promise.all([...live].map((end) => end()));
    return stopped.every(Boolean);
  }
  return { run, stop };
}
function mismatch() {
  return new ForgeFailure({
    message: "Peer identity mismatch",
    code: "PEER_IDENTITY_MISMATCH",
    retry: "never",
  });
}
async function bounded<T>(
  parent: AbortSignal,
  ms: number,
  work: (signal: AbortSignal) => Promise<T>,
  expired: T,
  discard?: (value: T) => Promise<void>,
) {
  parent.throwIfAborted();
  const control = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => control.abort(parent.reason);
  parent.addEventListener("abort", cancel, { once: true });
  try {
    const deadline = performance.now() + ms;
    const limit = new Promise<T>((resolve) => {
      control.signal.addEventListener("abort", () => resolve(expired), {
        once: true,
      });
      if (control.signal.aborted) resolve(expired);
      timeout = setTimeout(() => control.abort(), ms);
    });
    const value = await Promise.race([limit, work(control.signal)]);
    if (parent.aborted) {
      await discard?.(value);
      parent.throwIfAborted();
    }
    if (performance.now() >= deadline) {
      await discard?.(value);
      return expired;
    }
    return value;
  } finally {
    clearTimeout(timeout);
    parent.removeEventListener("abort", cancel);
  }
}

async function close(channel: MeshChannel, ms: number) {
  await bounded(
    new AbortController().signal,
    ms,
    async () => channel.close(),
    undefined,
  ).catch(() => undefined);
}
async function reachable<T>(attempt: () => Promise<T>) {
  try {
    return await attempt();
  } catch {
    return undefined;
  }
}
async function release<T>(signal: AbortSignal, send: () => T) {
  const stopped = Promise.withResolvers<never>();
  const cancel = () => stopped.reject(signal.reason);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await Promise.race([
      stopped.promise,
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        return send();
      }),
    ]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
export async function openMesh<C extends MeshChannel, T>(
  target: MeshTarget,
  routes: readonly MeshRoute<C>[],
  signal: AbortSignal,
  credentials: (channel: C, signal: AbortSignal) => T,
  timeoutMs?: number,
): Promise<T> {
  signal.throwIfAborted();
  if (
    (target.role !== "worker" && target.role !== "hub") ||
    !(target.publicKey instanceof KeyObject) ||
    target.publicKey.asymmetricKeyType !== "ed25519" ||
    target.publicKey.type !== "public"
  )
    throw mismatch();
  const key = target.publicKey;
  const ms = Math.min(10000, Math.max(1, timeoutMs ?? defaultStepMs));
  const sorted = [...routes].sort(
    (a, b) => priorities[a.kind] - priorities[b.kind],
  );
  let rejected = false;
  const running = new Set<string>();
  async function stopped(route: MeshRoute<C>) {
    if ((await reachable(async () => route.stop?.() ?? true)) !== true)
      running.add(route.kind);
  }
  for (let i = 0; i < sorted.length; i += 2) {
    const batch = sorted.slice(i, i + 2);
    const ready = await Promise.all(
      batch.map(async (route) => {
        const found = await reachable(() =>
          bounded(signal, ms, (s) => route.probe(target, ms, s), false),
        );
        await stopped(route);
        return found;
      }),
    );
    for (const [index, route] of batch.entries()) {
      if (!ready[index]) continue;
      const channel = await reachable(() =>
        bounded<C | undefined>(
          signal,
          timeoutMs === undefined ? (route.connectMs ?? ms) : ms,
          async (s) => {
            const opened = await route.connect(target, s);
            if (s.aborted) {
              if (opened) await close(opened, ms);
              return undefined;
            }
            return opened;
          },
          undefined,
          async (opened) => {
            if (opened) await close(opened, ms);
          },
        ),
      );
      if (!channel) {
        await stopped(route);
        continue;
      }
      try {
        try {
          const binding = channel.binding;
          if (
            channel.encrypted !== true ||
            typeof binding !== "string" ||
            !binding.trim()
          )
            throw mismatch();
          const nonce = randomBytes(32);
          const challenge = meshTranscript(target, binding, nonce);
          const proof = await bounded(
            signal,
            ms,
            (s) => channel.prove(nonce, s),
            undefined,
          );
          if (
            !(proof instanceof Uint8Array) ||
            proof.length !== 64 ||
            !verify(null, challenge, key, proof)
          )
            throw mismatch();
        } catch {
          signal.throwIfAborted();
          rejected = true;
          process.stderr.write(
            `Peer identity mismatch on ${route.kind}. Skipping this route.\n`,
          );
          continue;
        }
        return await release(signal, () => credentials(channel, signal));
      } finally {
        await close(channel, ms);
        await stopped(route);
      }
    }
  }
  signal.throwIfAborted();
  if (rejected) throw mismatch();
  throw new ForgeFailure({
    message:
      running.size > 0
        ? `Transport unreachable. A helper program may still be running for: ${[...running].join(", ")}.`
        : "Transport unreachable",
    code: "TRANSPORT_UNREACHABLE",
    retry: "safe",
  });
}
