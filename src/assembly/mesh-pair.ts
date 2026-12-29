import { createHash, createPublicKey, randomUUID } from "node:crypto";
import { createServer, connect, type AddressInfo } from "node:net";
import { once } from "node:events";
import { join as path } from "node:path";
import { lockDirectory } from "../adapters/fs/clone-files.ts";
import { processStartTime } from "../adapters/process/index.ts";
import { refuse } from "../core/trust/index.ts";
import { ForgeFailure } from "../contract/failure.ts";
import { meshIdentity, withMeshLock } from "./mesh-identity.ts";
import {
  readMeshTools,
  readMeshNodeConfig,
  writeMeshNodeConfig,
} from "./mesh-config.ts";
import { join, openInvite, type JoinDevice } from "./mesh-join.ts";
import type { JoinPeer } from "./mesh-join-codec.ts";
import { pickFreePort } from "./remote-connect.ts";

const host = "127.0.0.1";
const say = (text: string) => process.stderr.write(text + "\n");
const fingerprint = (pem: string) =>
  createHash("sha256")
    .update(createPublicKey(pem).export({ format: "der", type: "spki" }))
    .digest("hex");

function terminal(parent: AbortSignal) {
  const stop = new AbortController();
  const limit = AbortSignal.timeout(2147483647);
  const signal = AbortSignal.any([parent, stop.signal, limit]);
  const input = process.stdin;
  const raw = input.isRaw;
  const flowing = input.readableFlowing;
  const ends = ["end", "close", "error"] as const;
  let pending: ((text: string) => void) | undefined;
  let value = "";
  const cancel = () => stop.abort();
  function data(chunk: Buffer) {
    for (const c of chunk.toString()) {
      if (c === "\x03" || c === "\x04") return cancel();
      if (!pending) continue;
      if (c === "\r" || c === "\n") {
        pending(value);
        pending = undefined;
        value = "";
      } else if (c === "\x7f" || c === "\b") value = value.slice(0, -1);
      else if (value.length >= 8192) return cancel();
      else value += c;
    }
  }
  input.setRawMode(true);
  input.on("data", data);
  for (const event of ends) input.once(event, cancel);
  return {
    signal,
    cancel,
    ask(this: void, prompt: string) {
      signal.throwIfAborted();
      say(prompt);
      return new Promise<string>((resolve, reject) => {
        const abort = () => reject(new Error("Pairing cancelled"));
        signal.addEventListener("abort", abort, { once: true });
        pending = (answer) => {
          signal.removeEventListener("abort", abort);
          resolve(answer);
        };
      });
    },
    close() {
      cancel();
      value = "";
      for (const event of ends) input.off(event, cancel);
      input.off("data", data);
      if (!flowing) input.pause();
      if (!input.destroyed) input.setRawMode(raw);
    },
  };
}

async function invite(
  root: string,
  d: JoinDevice,
  ask: ReturnType<typeof terminal>["ask"],
) {
  let lock;
  try {
    lock = lockDirectory(path(root, "mesh-invite.lock"), processStartTime);
  } catch {
    refuse("INPUT_CONFLICT", "Close the active invite before another invite.");
  }
  let acceptedRole: JoinPeer["role"] = "worker";
  const server = createServer();
  try {
    server.listen({ host, port: 0, signal: d.signal });
    await once(server, "listening", { signal: d.signal });
    const { port } = server.address() as AddressInfo;
    d.own.lan = { host, port };
    const live = openInvite({
      ...d,
      addresses: [host],
      port,
      get acceptedRole() {
        return acceptedRole;
      },
      pending(peer) {
        acceptedRole = peer.role;
        void ask(
          `${peer.nodeId} (${peer.role}) requests access. SHA-256 ${fingerprint(peer.publicKeyPem)}\nType the code shown on that device:`,
        )
          .then((code) => live.confirm(code))
          .catch(() => live.close());
      },
    });
    server.on("connection", (socket) => void live.answer(socket));
    server.on("error", () => live.close());
    say("Copy this line to the other device. It works once for 5 minutes.");
    say(live.line);
    try {
      return await live.result;
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      live.close();
    }
  } finally {
    server.close();
    lock.release();
  }
}

export function trustedPeer(
  own: JoinPeer,
  peers: JoinPeer[],
  peer: JoinPeer,
  sharing = false,
): JoinPeer | undefined {
  const key = fingerprint(peer.publicKeyPem);
  let known: JoinPeer | undefined;
  for (const p of [own, ...peers]) {
    const name = p.nodeId === peer.nodeId;
    const sameKey = fingerprint(p.publicKeyPem) === key;
    if (!name && !sameKey) continue;
    if (known || p === own || !name || !sameKey)
      refuse("INPUT_CONFLICT", "This device name or key is already in use.");
    known = p;
  }
  if (!known && sharing)
    refuse("INPUT_CONFLICT", "Disable sharing before adding a device.");
  return known;
}

export async function pair(
  root: string,
  inviting: boolean,
  port: unknown,
  parent: AbortSignal,
): Promise<object> {
  const tty = terminal(parent);
  const { signal, ask } = tty;
  let failure: unknown;
  let confirmed: string | undefined;
  let remotePort: number | undefined;
  try {
    const keys = meshIdentity(root);
    const key = await keys.acquire();
    const own = await withMeshLock(root, () => {
      signal.throwIfAborted();
      const cfg = readMeshNodeConfig(root);
      const nodeId = cfg.nodeId ?? "device-" + randomUUID().slice(0, 8);
      const role = cfg.role === "off" ? "worker" : cfg.role;
      if (!cfg.nodeId || cfg.role !== role)
        writeMeshNodeConfig(root, { ...cfg, nodeId, role });
      return { nodeId, role, publicKeyPem: key.publicKeyPem() };
    });
    function lookup(peer: JoinPeer, cfg = readMeshNodeConfig(root)) {
      if (
        cfg.nodeId !== own.nodeId ||
        cfg.role !== own.role ||
        keys.read()?.publicKeyPem() !== own.publicKeyPem
      )
        refuse("INPUT_CONFLICT", "Check your device identity before pairing.");
      const sharing = cfg.files || readMeshTools(root, true)?.enabled;
      return trustedPeer(own, cfg.peers, peer, sharing);
    }
    const device: JoinDevice = {
      own,
      identity: { role: own.role, privateKey: key.privateKey },
      clock: Date.now,
      signal,
      lookup(peer) {
        try {
          remotePort = peer.lan?.port;
          return lookup(peer);
        } catch (error) {
          failure = error;
          tty.cancel();
          throw error;
        }
      },
    };
    if (!inviting) device.own.lan = { host, port: await pickFreePort() };
    async function accept() {
      let line = await ask("Paste the invite line:");
      return join({
        ...device,
        get line() {
          const copy = line;
          line = "";
          return copy;
        },
        async connect(_hosts, p, signal) {
          const socket = connect({ host, port: Number(port ?? p), signal });
          await once(socket, "connect", { signal });
          return socket;
        },
        showCode: (code) =>
          say("Type this code on the inviting device: " + code),
      });
    }
    const { peer, repair } = inviting
      ? await invite(root, device, ask)
      : await accept();
    confirmed = peer.nodeId;
    await withMeshLock(root, () => {
      signal.throwIfAborted();
      const cfg = readMeshNodeConfig(root);
      const { nodeId, role, publicKeyPem } = peer;
      const lan = { host, port: Number(port ?? remotePort) };
      const known = lookup(peer, cfg);
      if (!!known !== repair)
        refuse("INPUT_CONFLICT", "Trust changed during pairing.");
      if (known) {
        known.lan = lan;
        return writeMeshNodeConfig(root, cfg);
      }
      writeMeshNodeConfig(root, {
        ...cfg,
        enabled: true,
        transports: { ...cfg.transports, lan: { enabled: true } },
        peers: [...cfg.peers, { nodeId, role, publicKeyPem, lan }],
      });
    });
    confirmed = undefined;
    say(`Run forge mesh listen --port ${device.own.lan?.port}`);
    say("Both devices trust each other. Sharing settings are unchanged.");
    return { host, port: device.own.lan?.port };
  } catch (error) {
    if (failure instanceof ForgeFailure) throw failure;
    if (confirmed)
      refuse(
        error instanceof ForgeFailure && error.error.code === "INPUT_CONFLICT"
          ? "INPUT_CONFLICT"
          : "UNAVAILABLE",
        `Pairing confirmed with ${confirmed}. Local trust could not be saved reliably. The other device may already trust you. Check local settings and retry with a new invite.`,
      );
    if (error instanceof ForgeFailure) throw error;
    refuse("UNAVAILABLE", "Pairing stopped. Start a new invite.");
  } finally {
    tty.close();
  }
}
