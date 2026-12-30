import { type KeyObject, createPublicKey } from "node:crypto";
import { ForgeFailure } from "./failure.ts";

function isAbsolutePath(value: string): boolean {
  return /^(?:\/|\\\\[^\\/]|[A-Za-z]:[/\\])/.test(value);
}

export function invalidMeshConfig(): never {
  throw new ForgeFailure({
    code: "INPUT_INVALID",
    retry: "never",
    message: "Invalid mesh node configuration",
  });
}
function fields(value: unknown, keys: string[]) {
  if (
    !value ||
    typeof value !== "object" ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    Reflect.ownKeys(value).some(
      (k) => typeof k !== "string" || !keys.includes(k),
    )
  )
    invalidMeshConfig();
  return value as Record<string, unknown>;
}
function flag(value: unknown) {
  if (value === undefined) return false;
  return typeof value === "boolean" ? value : invalidMeshConfig();
}
function hasControlChar(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0)!;
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029
    )
      return true;
  }
  return false;
}
function name(value: unknown) {
  return typeof value === "string" &&
    value.trim() === value &&
    value.length > 0 &&
    !value.startsWith("-") &&
    !hasControlChar(value)
    ? value
    : invalidMeshConfig();
}
function numberIn(value: unknown, min = 1, max = 65535) {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= min &&
    value <= max
    ? value
    : invalidMeshConfig();
}
function role(value: unknown): "hub" | "worker" {
  return value === "hub" || value === "worker" ? value : invalidMeshConfig();
}
function publicKey(value: unknown) {
  if (typeof value !== "string") invalidMeshConfig();
  const pem = value.trim();
  if (
    !/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END PUBLIC KEY-----$/.test(
      pem,
    )
  )
    invalidMeshConfig();
  try {
    const key = createPublicKey(pem);
    if (
      key.asymmetricKeyType === "ed25519" &&
      key
        .export({ format: "pem", type: "spki" })
        .toString()
        .trim()
        .replaceAll("\n", "") === pem.replace(/[\r\n]/g, "")
    )
      return pem;
  } catch {
    return invalidMeshConfig();
  }
  return invalidMeshConfig();
}
function peer(value: unknown) {
  const p = fields(value, [
    "nodeId",
    "role",
    "publicKeyPem",
    "lan",
    "tailscale",
    "ssh",
  ]);
  const lan = p.lan === undefined ? undefined : fields(p.lan, ["host", "port"]);
  const tail =
    p.tailscale === undefined
      ? undefined
      : fields(p.tailscale, ["machine", "port"]);
  const ssh =
    p.ssh === undefined
      ? undefined
      : fields(p.ssh, [
          "destination",
          "sshPort",
          "servePort",
          "knownHostsFile",
        ]);
  return {
    nodeId: name(p.nodeId),
    role: role(p.role),
    publicKeyPem: publicKey(p.publicKeyPem),
    ...(lan && { lan: { host: name(lan.host), port: numberIn(lan.port) } }),
    ...(tail && {
      tailscale: { machine: name(tail.machine), port: numberIn(tail.port) },
    }),
    ...(ssh && {
      ssh: {
        destination: name(ssh.destination),
        sshPort: numberIn(ssh.sshPort),
        servePort: numberIn(ssh.servePort),
        knownHostsFile: name(ssh.knownHostsFile),
      },
    }),
  };
}
function transport(value: unknown) {
  return {
    enabled: flag(
      fields(value === undefined ? {} : value, ["enabled"]).enabled,
    ),
  };
}
export function validateMeshNodeConfig(raw: unknown): MeshNodeConfig {
  const {
    v,
    enabled: e,
    files,
    settings: s,
    role: r = "off",
    nodeId: id,
    transports: t = {},
    telemetry: m = {},
    peers: list = [],
  } = fields(raw, [
    "v",
    "files",
    "settings",
    "enabled",
    "role",
    "nodeId",
    "transports",
    "telemetry",
    "peers",
  ]);
  const enabled = flag(e);
  const nodeId = id === undefined && !enabled ? undefined : name(id);
  const localRole = r === "off" && !enabled ? ("off" as const) : role(r);
  if (v !== 1 || !Array.isArray(list) || list.length > 64) invalidMeshConfig();
  const peers = Array.from(list, peer);
  if (
    new Set(peers.map((p) => p.nodeId)).size !== peers.length ||
    peers.some((p) => p.nodeId === nodeId)
  )
    invalidMeshConfig();
  const settings =
    s === undefined
      ? undefined
      : typeof s === "string" &&
          s.length <= 4096 &&
          isAbsolutePath(s) &&
          !hasControlChar(s)
        ? s
        : invalidMeshConfig();
  const { lan, tailscale, ssh } = fields(t, ["lan", "tailscale", "ssh"]);
  const {
    enabled: active,
    intervalMs = 15000,
    ttlMs = 60000,
  } = fields(m, ["enabled", "intervalMs", "ttlMs"]);
  return {
    v: 1 as const,
    enabled,
    role: localRole,
    ...(flag(files) && { files: true as const }),
    ...(settings && { settings }),
    ...(nodeId && { nodeId }),
    transports: {
      lan: transport(lan),
      tailscale: transport(tailscale),
      ssh: transport(ssh),
    },
    telemetry: {
      enabled: flag(active),
      intervalMs: numberIn(intervalMs, 5000, 300000),
      ttlMs: numberIn(ttlMs, 5000, 300000),
    },
    peers,
  };
}
export function defaultMeshNodeConfig(): MeshNodeConfig {
  return validateMeshNodeConfig({ v: 1 });
}
export function resolvePinnedPeer(
  config: MeshNodeConfig,
  nodeId: string,
): (Peer & { publicKey: KeyObject }) | undefined {
  const p =
    config.enabled && config.peers.find((entry) => entry.nodeId === nodeId);
  return p ? { ...p, publicKey: createPublicKey(p.publicKeyPem) } : undefined;
}
interface Peer {
  nodeId: string;
  role: "hub" | "worker";
  publicKeyPem: string;
  lan?: { host: string; port: number };
  tailscale?: { machine: string; port: number };
  ssh?: {
    destination: string;
    sshPort: number;
    servePort: number;
    knownHostsFile: string;
  };
}
export interface MeshNodeConfig {
  v: 1;
  files?: true;
  settings?: string;
  enabled: boolean;
  role: "off" | Peer["role"];
  nodeId?: string;
  transports: Record<"lan" | "tailscale" | "ssh", { enabled: boolean }>;
  telemetry: { enabled: boolean; intervalMs: number; ttlMs: number };
  peers: Peer[];
}
