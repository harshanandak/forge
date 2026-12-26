import { KeyObject, randomBytes, verify } from "node:crypto";
import {
  priorities,
  meshTranscript,
  type MeshChannel,
  type MeshTarget,
  type TransportAdapter,
} from "../ports/node-mesh.ts";
import { ForgeFailure } from "../contract/failure.ts";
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
    const limit = new Promise<T>((resolve) => {
      control.signal.addEventListener("abort", () => resolve(expired), {
        once: true,
      });
      timeout = setTimeout(() => control.abort(), ms);
    });
    const value = await Promise.race([limit, work(control.signal)]);
    if (parent.aborted) {
      await discard?.(value);
      parent.throwIfAborted();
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
async function reachable<T>(signal: AbortSignal, attempt: () => Promise<T>) {
  try {
    return await attempt();
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
}
async function release<T>(signal: AbortSignal, send: () => T) {
  signal.throwIfAborted();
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
  routes: readonly TransportAdapter<C>[],
  signal: AbortSignal,
  credentials: (channel: C, signal: AbortSignal) => T,
  timeoutMs = 1500,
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
  const ms = Math.min(10000, Math.max(1, timeoutMs));
  const sorted = [...routes].sort(
    (a, b) => priorities[a.kind] - priorities[b.kind],
  );
  for (let i = 0; i < sorted.length; i += 2) {
    const batch = sorted.slice(i, i + 2);
    const ready = await Promise.all(
      batch.map((route) =>
        reachable(signal, () =>
          bounded(signal, ms, (s) => route.probe(target, ms, s), false),
        ),
      ),
    );
    for (const [index, route] of batch.entries()) {
      if (!ready[index]) continue;
      const channel = await reachable(signal, () =>
        bounded<C | undefined>(
          signal,
          ms,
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
        signal.throwIfAborted();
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
          throw mismatch();
        }
        signal.throwIfAborted();
        return await release(signal, () => credentials(channel, signal));
      } finally {
        await close(channel, ms);
      }
    }
  }
  signal.throwIfAborted();
  throw new ForgeFailure({
    message: "Transport unreachable",
    code: "TRANSPORT_UNREACHABLE",
    retry: "safe",
  });
}
