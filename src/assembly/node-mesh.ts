import { randomUUID, verify } from "node:crypto";
import {
  priorities,
  type MeshChannel,
  type MeshTarget,
  type TransportAdapter,
} from "../ports/node-mesh.ts";
function mismatch() {
  return Object.assign(new Error("Peer identity mismatch"), {
    code: "PEER_IDENTITY_MISMATCH",
    retry: "never",
  });
}
async function bounded<T>(
  parent: AbortSignal,
  ms: number,
  work: (signal: AbortSignal) => Promise<T>,
  expired: T,
  discard?: (value: T) => void,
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
      discard?.(value);
      parent.throwIfAborted();
    }
    return value;
  } finally {
    clearTimeout(timeout);
    parent.removeEventListener("abort", cancel);
  }
}
export async function openMesh<C extends MeshChannel, T>(
  target: MeshTarget,
  routes: readonly TransportAdapter<C>[],
  signal: AbortSignal,
  credentials: (channel: C, signal: AbortSignal) => T,
  timeoutMs = 1500,
): Promise<T> {
  if (
    target.role === "relay" ||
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
        bounded(signal, ms, (s) => route.probe(target, ms, s), false),
      ),
    );
    for (const [index, route] of batch.entries()) {
      if (!ready[index]) continue;
      const channel = await bounded(
        signal,
        ms,
        async (s) => {
          const opened = await route.connect(target, s);
          if (s.aborted) {
            opened?.close();
            return undefined;
          }
          return opened;
        },
        undefined,
        (opened) => opened?.close(),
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
            !binding
          )
            throw mismatch();
          const challenge = Buffer.from(
            JSON.stringify([
              "forge-mesh-v1",
              target.role,
              binding,
              randomUUID(),
            ]),
          );
          const proof = await bounded(
            signal,
            ms,
            (s) => channel.prove(Uint8Array.from(challenge), s),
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
        return await credentials(channel, signal);
      } finally {
        channel.close();
      }
    }
  }
  signal.throwIfAborted();
  throw Object.assign(new Error("Transport unreachable"), {
    code: "TRANSPORT_UNREACHABLE",
    retry: "safe",
  });
}
