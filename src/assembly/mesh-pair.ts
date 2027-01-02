import {
  generateKeyPairSync,
  createHash,
  createPublicKey,
  randomUUID,
} from "node:crypto";
import { createServer, connect, type AddressInfo } from "node:net";
import { once } from "node:events";
import { join as path } from "node:path";
import { lockDirectory } from "../adapters/fs/clone-files.ts";
import { processStartTime } from "../adapters/process/index.ts";
import { refuse } from "../core/trust/index.ts";
import { onAbort } from "../contract/abort.ts";
import { escapeDisplayText } from "../contract/display-text.ts";
import { ForgeFailure } from "../contract/failure.ts";
import { MeshKey, meshIdentity, withMeshLock } from "./mesh-identity.ts";
import * as mesh from "./mesh-config.ts";
import { join, openInvite, type JoinDevice } from "./mesh-join.ts";
import { selectLanAddress } from "./mesh-listen-addresses.ts";
import { joinName, readJoinLine, type JoinPeer } from "./mesh-join-codec.ts";
import { pickFreePort } from "./remote-connect.ts";

import { createDeviceFiles } from "../adapters/fs/device-identity.ts";
import { windowsPrivateFiles } from "../adapters/process/windows-acl.ts";
import { privateFileGuard } from "../adapters/store-sqlite/private-files.ts";

export function pairingFiles(
  deviceRoot: string,
): ReturnType<typeof createDeviceFiles> {
  return createDeviceFiles(
    { deviceRoot },
    process.platform === "win32"
      ? privateFileGuard(windowsPrivateFiles(), { requireOwner: true })
      : undefined,
    "mesh",
    processStartTime,
  );
}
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
  const offAbort = onAbort(signal, () => pending?.reject(signal.reason));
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
    offAbort();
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
function describeLan(peer: JoinPeer) {
  return `${peer.nodeId} (${peer.role}) at ${peer.lan?.host}:${peer.lan?.port}. SHA-256 ${fingerprint(peer.publicKeyPem)}`;
}
function listenerFile(port: number) {
  return (
    "listener-" +
    String(port).replace(/\d/g, (digit) =>
      String.fromCharCode(97 + Number(digit)),
    )
  );
}

export function markListener(
  root: string,
): (hosts: string[], port: number) => void {
  const files = pairingFiles(root);
  const start = processStartTime(process.pid);
  return (hosts: string[], port: number) => {
    if (!start) return;
    if (hosts.length)
      files.write(
        listenerFile(port),
        [process.pid, start, port, ...hosts].join("\n"),
      );
    else files.remove(listenerFile(port));
  };
}

async function checkPort(
  root: string,
  local: string,
  port: number,
  inviting: boolean,
  signal: AbortSignal,
) {
  for (const bind of inviting ? [host] : [host, local]) {
    const probe = createServer((socket) => socket.destroy());
    try {
      probe.listen({ host: bind, port, signal });
      await once(probe, "listening", { signal });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== "EADDRINUSE" && code !== "EACCES") throw error;
      if (!inviting && code === "EADDRINUSE") {
        const [pid, start, active, ...hosts] =
          pairingFiles(root).read(listenerFile(port))?.split("\n") ?? [];
        if (
          start &&
          active === String(port) &&
          hosts.includes(bind) &&
          processStartTime(Number(pid)) === start
        )
          continue;
      }
      refuse(
        "UNAVAILABLE",
        inviting
          ? "Port already in use. Stop your forge mesh listen or choose another --port."
          : `Port ${port} is already in use. Choose another --port.`,
      );
    } finally {
      probe.close();
    }
  }
}

async function invite(
  root: string,
  d: JoinDevice,
  ask: Ask,
  save: (result: InviteResult) => Promise<void>,
) {
  const route = d.own.lan;
  const bind = route?.host ?? host;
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
    server.listen({ host: bind, port: route?.port ?? 0, signal: d.signal });
    await once(server, "listening", { signal: d.signal }).catch(
      (error: unknown) => {
        if (
          route &&
          error instanceof Error &&
          "code" in error &&
          (error.code === "EADDRINUSE" || error.code === "EACCES")
        )
          refuse(
            "UNAVAILABLE",
            "Port already in use. Stop your forge mesh listen or choose another --port.",
          );
        throw error;
      },
    );
    const { port } = server.address() as AddressInfo;
    d.own.lan = { host: bind, port };
    const options: Parameters<typeof openInvite>[0] = {
      ...d,
      ...(route && { network: "lan" as const }),
      addresses: [bind],
      port,
      acceptedRole: "worker",
      pending(peer) {
        options.acceptedRole = peer.role;
        void ask(
          route
            ? describeLan(peer) +
                " requests access. Check the other screen. Type the code shown on that device:"
            : `${safeText(peer.nodeId)} (${safeRole(peer.role)}) requests access. SHA-256 ${fingerprint(peer.publicKeyPem)}\nType the code shown on that device:`,
        )
          .then((code) => live.confirm(code))
          .catch(() => live.close());
      },
    };
    const live = openInvite(options);
    const counts = new Map<string, number>();
    server.on("connection", (socket) => {
      const source = socket.remoteAddress;
      if (route) {
        if (!source || (counts.get(source) ?? 0) >= 4) {
          socket.destroy();
          return;
        }
        counts.set(source, (counts.get(source) ?? 0) + 1);
        socket.once("close", () => {
          const left = (counts.get(source) ?? 1) - 1;
          if (left) counts.set(source, left);
          else counts.delete(source);
        });
      }
      void live.answer(socket, source);
    });
    if (route)
      say("This computer: " + describeLan(d.own) + ". Ctrl+C cancels.");
    server.on("error", () => live.close());
    say(
      `Copy this line to the other device. Valid for 5 minutes.\n${live.line}`,
    );
    const result = await live.result.finally(() => {
      if (route) live.close();
    });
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
      refuse(
        "INPUT_CONFLICT",
        "This device name or key is already in use. Check the saved identity before using forge mesh untrust <name>.",
      );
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
  on?: unknown,
  address?: string,
): Promise<object> {
  const tty = terminal(parent);
  const { signal, ask } = tty;
  let lan = inviting && on === "lan";
  let destination = "";
  let identical = false;
  let remotePort: number | undefined;
  let lookupError: unknown;
  let shown: boolean | undefined;
  try {
    if (
      inviting &&
      !lan &&
      (address !== undefined || port !== undefined || on !== undefined)
    )
      refuse("INPUT_INVALID", "Use --on lan with --address or --port.");
    const initial = await withMeshLock(root, () =>
      mesh.readMeshNodeConfig(root),
    );
    const nodeId = initial.nodeId ?? "device-" + randomUUID().slice(0, 8);
    if (!joinName.test(nodeId))
      refuse(
        "INPUT_INVALID",
        "Use a device name of 1 to 128 ASCII letters, digits, dots, underscores or hyphens.",
      );
    const line = inviting ? "" : await ask("Paste the invite line:");
    if (!inviting) {
      const parsed = readJoinLine(line);
      lan = parsed.network === "lan";
      if (!lan && address !== undefined)
        refuse("INPUT_INVALID", "Use --address only with a LAN invite.");
    }
    const local = lan ? selectLanAddress(address) : host;
    const keys = meshIdentity(root);
    let saved = keys.read();
    const key = saved ?? new MeshKey(generateKeyPairSync("ed25519").privateKey);
    const own: JoinPeer = {
      nodeId,
      role: initial.role === "off" ? "worker" : initial.role,
      publicKeyPem: key.publicKeyPem(),
    };
    const files = pairingFiles(root);
    function lookup(peer?: JoinPeer, cfg = mesh.readMeshNodeConfig(root)) {
      if (
        cfg.nodeId !== initial.nodeId ||
        cfg.role !== initial.role ||
        keys.read()?.publicKeyPem() !== saved?.publicKeyPem()
      )
        refuse("INPUT_CONFLICT", "Check your device identity before pairing.");
      if (!peer) return;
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
      clock: lan ? () => Math.floor(performance.now()) : Date.now,
      signal,
      lookup(peer) {
        try {
          const known = lookup(peer);
          const p = lan ? peer.lan?.port : (port ?? peer.lan?.port);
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
    const saveIdentity = (code = "") =>
      withMeshLock(root, () => {
        signal.throwIfAborted();
        const cfg = mesh.readMeshNodeConfig(root);
        lookup(undefined, cfg);
        const fmt = { format: "pem", type: "pkcs8" } as const;
        if (!saved)
          files.write("node-key.pem", String(key.privateKey.export(fmt)));
        if (!cfg.nodeId) mesh.writeMeshNodeConfig(root, { ...cfg, nodeId });
        initial.nodeId = nodeId;
        saved = key;
        return code;
      }).catch((error: unknown) => {
        lookupError = error;
        throw error;
      });
    async function saveTrust({ peer, repair, grant }: InviteResult) {
      if (!inviting) say("Accepted by " + describePeer(peer, grant.role));
      let keptOff: { label: string; setting: string }[] = [];
      await withMeshLock(root, () => {
        signal.throwIfAborted();
        const cfg = mesh.readMeshNodeConfig(root);
        const { nodeId, role, publicKeyPem } = peer;
        const route =
          lan && peer.lan
            ? peer.lan
            : { host, port: Number(port ?? remotePort) };
        const known = lookup(peer, cfg);
        if (!!known !== repair)
          refuse("INPUT_CONFLICT", "Trust changed during pairing.");
        if (lan && device.own.lan)
          files.write("listener-port", String(device.own.lan.port));
        cfg.nodeId = own.nodeId;
        cfg.role = own.role;
        if (known) {
          const unchanged =
            lan &&
            known.lan?.host === route.host &&
            known.lan.port === route.port;
          known.lan = route;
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
          if (unchanged && initial.nodeId && initial.role === own.role) {
            identical = true;
            return;
          }
          return mesh.writeMeshNodeConfig(root, cfg);
        }
        mesh.writeMeshNodeConfig(root, {
          ...cfg,
          enabled: true,
          transports: { ...cfg.transports, lan: { enabled: true } },
          peers: [...cfg.peers, { nodeId, role, publicKeyPem, lan: route }],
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
    if (lan) {
      const usual = Number(files.read("listener-port"));
      const chosen = Number(port ?? (usual || 4820));
      if (!Number.isInteger(chosen) || chosen < 1 || chosen > 65535)
        refuse("INPUT_INVALID", "Choose a valid --port.");
      device.own.lan = { host: local, port: chosen };
      const peer = inviting ? undefined : readJoinLine(line).inviter;
      if (peer) lookup(peer);
      await checkPort(root, local, chosen, inviting, signal);
      if (peer) {
        say("This computer: " + describeLan(device.own));
        const answer = await ask(
          "Check the other screen. Trust " +
            describeLan(peer) +
            " if it accepts you? Sharing stays unchanged. [y/N]",
        );
        if (!/^(y|yes)$/i.test(answer))
          refuse("INPUT_INVALID", "Pairing cancelled.");
        destination = peer.lan?.host + ":" + peer.lan?.port;
      }
    } else if (!inviting) device.own.lan = { host, port: await pickFreePort() };
    if (!inviting) await saveIdentity();
    const askCode: Ask = (prompt) =>
      ask(prompt).then((code) =>
        /^[2-9A-HJ-NP-Z]{8}$/.test(code) ? saveIdentity(code) : code,
      );
    if (inviting) await invite(root, device, askCode, saveTrust);
    else
      await saveTrust(
        await join({
          ...device,
          line,
          async connect(_hosts, p, signal) {
            const socket = connect({
              host: lan ? _hosts[0]! : host,
              ...(lan && { localAddress: local }),
              port: Number(lan ? p : (port ?? p)),
              signal,
            });
            await once(socket, "connect", { signal });
            return socket;
          },
          showCode(code, inviter) {
            if (inviter) say("Joining " + describePeer(inviter));
            say("Type this code on the inviting device: " + code);
          },
        }),
      );
    if (lan) {
      say(
        `Local trust ${identical ? "unchanged" : "saved"}. Sharing settings are unchanged. Run forge mesh listen --on lan --address ${local} --port ${device.own.lan?.port}`,
      );
      return { host: local, port: device.own.lan?.port };
    }
    say(`Run forge mesh listen --port ${device.own.lan?.port}`);
    say("Both devices trust each other. Sharing settings are unchanged.");
    return { host, port: device.own.lan?.port };
  } catch (error) {
    if (signal.reason instanceof ForgeFailure) throw signal.reason;
    if (lookupError instanceof ForgeFailure) throw lookupError;
    if (error instanceof ForgeFailure) throw error;
    if (
      lan &&
      error instanceof Error &&
      ["expired", "wrong-code", "used"].includes(error.message)
    )
      refuse(
        "UNAVAILABLE",
        "Invitation expired, already claimed or code rejected. Start a new invite.",
      );
    if (destination && !signal.aborted)
      refuse(
        "UNAVAILABLE",
        `Pairing with ${destination} stopped. Check the LAN and inbound TCP permission. The other device may already trust you. Start a new invite to repair both sides.`,
      );
    refuse("UNAVAILABLE", "Pairing stopped. Start a new invite.");
  } finally {
    tty.close();
  }
}
