import { createHash, createPublicKey, randomUUID } from "node:crypto";
import { createServer, connect, type AddressInfo } from "node:net";
import { once } from "node:events";
import { join as path } from "node:path";
import { lockDirectory } from "../adapters/fs/clone-files.ts";
import { processStartTime } from "../adapters/process/index.ts";
import { refuse } from "../core/trust/index.ts";
import { escapeDisplayText } from "../contract/display-text.ts";
import { ForgeFailure } from "../contract/failure.ts";
import { meshIdentity, withMeshLock } from "./mesh-identity.ts";
import * as mesh from "./mesh-config.ts";
import { join, openInvite, type JoinDevice } from "./mesh-join.ts";
import type { JoinPeer } from "./mesh-join-codec.ts";
import { pickFreePort } from "./remote-connect.ts";

const host = "127.0.0.1";
const say = (text: string) => process.stderr.write(text + "\n");
const fingerprint = (pem: string) =>
  createHash("sha256")
    .update(createPublicKey(pem).export({ format: "der", type: "spki" }))
    .digest("hex");
function safeText(value: string, max = 64): string {
  const parts: string[] = [];
  let length = 0;
  for (const ch of value) {
    const escaped = escapeDisplayText(ch, "fragment");
    if (length + escaped.length > max) {
      let out = "";
      for (const part of parts) {
        if (out.length + part.length > max - 3) break;
        out += part;
      }
      return out + "...";
    }
    parts.push(escaped);
    length += escaped.length;
  }
  return parts.join("") || "unknown";
}
function safeRole(role: unknown): "hub" | "worker" | "unknown" {
  return role === "hub" || role === "worker" ? role : "unknown";
}
export function describePeer(peer: JoinPeer, grantedRole?: string): string {
  const access = grantedRole ? ` as ${safeRole(grantedRole)}` : "";
  return `${safeText(peer.nodeId)} (${safeRole(peer.role)})${access}. SHA-256 ${fingerprint(peer.publicKeyPem)}. Can ask for status and copy offered files; sharing stays unchanged.`;
}

function terminal(parent: AbortSignal) {
  const stop = new AbortController();
  const signal = AbortSignal.any([parent, stop.signal]);
  const input = process.stdin;
  const { isRaw, readableFlowing } = input;
  const ends = ["end", "close", "error"] as const;
  let pending: PromiseWithResolvers<string> | undefined;
  let closed = false;
  signal.onabort = () => pending?.reject(signal.reason);
  let value = "";
  const cancel = () => stop.abort();
  const restoreMode = () => {
    try {
      if (!input.destroyed) input.setRawMode(Boolean(isRaw));
    } catch {
      return;
    }
  };
  function data(chunk: Buffer) {
    for (const c of chunk.toString()) {
      if (c === "\x03" || c === "\x04") return cancel();
      if (!pending) continue;
      if (c === "\r" || c === "\n") {
        pending.resolve(value);
        pending = undefined;
        value = "";
      } else if (c === "\x7f" || c === "\b") value = value.slice(0, -1);
      else if (value.length >= 8192) return cancel();
      else value += c;
    }
  }
  function close() {
    if (closed) return;
    closed = true;
    process.off("exit", restoreMode);
    cancel();
    signal.onabort = null;
    value = "";
    for (const event of ends) input.off(event, cancel);
    input.off("data", data);
    if (!readableFlowing) input.pause();
    restoreMode();
  }
  try {
    process.once("exit", restoreMode);
    input.setRawMode(true);
    input.on("data", data);
    for (const event of ends) input.once(event, cancel);
  } catch (error) {
    close();
    throw error;
  }
  return {
    signal,
    stop,
    ask(this: void, prompt: string) {
      signal.throwIfAborted();
      say(prompt);
      pending = Promise.withResolvers<string>();
      return pending.promise;
    },
    close,
  };
}

type Ask = ReturnType<typeof terminal>["ask"];
type InviteResult = Awaited<ReturnType<typeof openInvite>["result"]>;
async function invite(
  root: string,
  d: JoinDevice,
  ask: Ask,
  save: (result: InviteResult) => Promise<void>,
) {
  let lock;
  try {
    lock = lockDirectory(path(root, "mesh-invite.lock"), processStartTime);
  } catch {
    refuse("INPUT_CONFLICT", "Close the active invite before another invite.");
  }
  const server = createServer();
  let closing: Promise<void> | undefined;
  const closeServer = () =>
    (closing ??= new Promise<void>((resolve) => server.close(() => resolve())));
  try {
    server.listen({ host, port: 0, signal: d.signal });
    await once(server, "listening", { signal: d.signal });
    const { port } = server.address() as AddressInfo;
    d.own.lan = { host, port };
    const options: Parameters<typeof openInvite>[0] = {
      ...d,
      addresses: [host],
      port,
      acceptedRole: "worker",
      pending(peer) {
        options.acceptedRole = peer.role;
        void ask(
          `${safeText(peer.nodeId)} (${safeRole(peer.role)}) requests access. SHA-256 ${fingerprint(peer.publicKeyPem)}\nType the code shown on that device:`,
        )
          .then((code) => live.confirm(code))
          .catch(() => live.close());
      },
    };
    const live = openInvite(options);
    server.on("connection", (socket) => void live.answer(socket));
    server.on("error", () => live.close());
    say(
      `Copy this line to the other device. Valid for 5 minutes.\n${live.line}`,
    );
    const result = await live.result;
    void closeServer();
    await save(result);
    return result;
  } finally {
    const notice = setTimeout(
      () => say("Closing pairing connections..."),
      1000,
    );
    try {
      await closeServer();
    } finally {
      clearTimeout(notice);
    }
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
  const exact = peers.some(
    (p) => p.nodeId === peer.nodeId && fingerprint(p.publicKeyPem) === key,
  );
  let known: JoinPeer | undefined;
  for (const p of [own, ...peers]) {
    const name = exact
      ? p.nodeId === peer.nodeId
      : p.nodeId.toLowerCase() === peer.nodeId.toLowerCase();
    const sameKey = fingerprint(p.publicKeyPem) === key;
    if (!name && !sameKey) continue;
    if (known || p === own || !name || !sameKey || p.nodeId !== peer.nodeId)
      refuse("INPUT_CONFLICT", "This device name or key is already in use.");
    if (p.role !== peer.role)
      refuse(
        "INPUT_CONFLICT",
        `${peer.nodeId} is already saved as ${p.role}, not ${peer.role}. Run forge mesh untrust ${peer.nodeId}, then pair again.`,
      );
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
  let remotePort: number | undefined;
  let lookupError: unknown;
  let shown: boolean | undefined;
  try {
    const keys = meshIdentity(root);
    const key = await keys.acquire();
    const own = await withMeshLock(root, () => {
      signal.throwIfAborted();
      const cfg = mesh.readMeshNodeConfig(root);
      const nodeId = cfg.nodeId ?? "device-" + randomUUID().slice(0, 8);
      const role = cfg.role === "off" ? "worker" : cfg.role;
      if (!cfg.nodeId || cfg.role !== role)
        mesh.writeMeshNodeConfig(root, { ...cfg, nodeId, role });
      return { nodeId, role, publicKeyPem: key.publicKeyPem() };
    });
    function lookup(peer: JoinPeer, cfg = mesh.readMeshNodeConfig(root)) {
      if (
        cfg.nodeId !== own.nodeId ||
        cfg.role !== own.role ||
        keys.read()?.publicKeyPem() !== own.publicKeyPem
      )
        refuse("INPUT_CONFLICT", "Check your device identity before pairing.");
      const sharing =
        cfg.files ||
        cfg.settings !== undefined ||
        mesh.readMeshTools(root, true)?.enabled;
      const known = trustedPeer(own, cfg.peers, peer, sharing);
      if (shown !== undefined && !!known !== shown)
        refuse("INPUT_CONFLICT", "Trust changed during pairing.");
      shown = !!known;
      return known;
    }
    const device: JoinDevice = {
      own,
      identity: { role: own.role, privateKey: key.privateKey },
      clock: Date.now,
      signal,
      lookup(peer) {
        try {
          const known = lookup(peer);
          const p = port ?? peer.lan?.port;
          if (!Number.isInteger(p) || Number(p) < 1 || Number(p) > 65535)
            refuse("INPUT_INVALID", "Peer is missing a valid LAN port.");
          remotePort = peer.lan?.port;
          return known;
        } catch (error) {
          lookupError ??= error;
          throw error;
        }
      },
    };
    async function saveTrust({ peer, repair, grant }: InviteResult) {
      if (!inviting) say("Accepted by " + describePeer(peer, grant.role));
      let keptOff: { label: string; setting: string }[] = [];
      await withMeshLock(root, () => {
        signal.throwIfAborted();
        const cfg = mesh.readMeshNodeConfig(root);
        const { nodeId, role, publicKeyPem } = peer;
        const lan = { host, port: Number(port ?? remotePort) };
        const known = lookup(peer, cfg);
        if (!!known !== repair)
          refuse("INPUT_CONFLICT", "Trust changed during pairing.");
        if (known) {
          known.lan = lan;
          keptOff = [
            ...(!cfg.enabled
              ? [{ label: "device access", setting: '"enabled": true' }]
              : []),
            ...(!cfg.transports.lan.enabled
              ? [
                  {
                    label: "local-network search",
                    setting: '"transports": { "lan": { "enabled": true } }',
                  },
                ]
              : []),
          ];
          return mesh.writeMeshNodeConfig(root, cfg);
        }
        mesh.writeMeshNodeConfig(root, {
          ...cfg,
          enabled: true,
          transports: { ...cfg.transports, lan: { enabled: true } },
          peers: [...cfg.peers, { nodeId, role, publicKeyPem, lan }],
        });
      }).catch((error: unknown) => {
        refuse(
          error instanceof ForgeFailure && error.error.code === "INPUT_CONFLICT"
            ? "INPUT_CONFLICT"
            : "UNAVAILABLE",
          `Pairing confirmed with ${safeText(peer.nodeId)}. Local trust could not be saved reliably. The other device may already trust you. Check local settings and retry with a new invite.`,
        );
      });
      if (keptOff.length) {
        const labels = keptOff.map((entry) => entry.label).join(" and ");
        const settings = keptOff.map((entry) => entry.setting).join(" and ");
        say(
          `Kept ${labels} off. To turn it on, set ${settings} in mesh-node.json.`,
        );
      }
    }
    if (!inviting) device.own.lan = { host, port: await pickFreePort() };
    if (inviting) await invite(root, device, ask, saveTrust);
    else
      await saveTrust(
        await join({
          ...device,
          line: await ask("Paste the invite line:"),
          async connect(_hosts, p, signal) {
            const socket = connect({ host, port: Number(port ?? p), signal });
            await once(socket, "connect", { signal });
            return socket;
          },
          showCode(code, inviter) {
            if (inviter) say("Joining " + describePeer(inviter));
            say("Type this code on the inviting device: " + code);
          },
        }),
      );
    say(`Run forge mesh listen --port ${device.own.lan?.port}`);
    say("Both devices trust each other. Sharing settings are unchanged.");
    return { host, port: device.own.lan?.port };
  } catch (error) {
    if (signal.reason instanceof ForgeFailure) throw signal.reason;
    if (lookupError instanceof ForgeFailure) throw lookupError;
    if (error instanceof ForgeFailure) throw error;
    refuse("UNAVAILABLE", "Pairing stopped. Start a new invite.");
  } finally {
    tty.close();
  }
}
