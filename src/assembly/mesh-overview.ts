import { resolve } from "node:path";
import { openDeviceRecordStore } from "../adapters/store-sqlite/index.ts";
import { compareVersions, parseVersion } from "../contract/version.ts";
import { buildIdentity } from "../version.ts";
import {
  credentialStore,
  openCloudFiles,
  readBinding,
  type CloudBinding,
} from "./cloud-profile.ts";
import { readMeshNodeConfig, readMeshTools } from "./mesh-config.ts";
import { meshIdentity } from "./mesh-identity.ts";
import { peerRoutes, type MeshNodeDeps } from "./mesh-node.ts";
import { askMeshStatus } from "./mesh-status.ts";
import { projectManifestRoot } from "./providers.ts";
import { deviceStoreSecurity } from "./state.ts";
import { ForgeFailure } from "../contract/failure.ts";

function inspect<T>(read: () => T) {
  try {
    return read();
  } catch {
    return null;
  }
}
async function waiting(deviceRoot: string, binding: CloudBinding) {
  const opened = await openDeviceRecordStore(
    resolve(deviceRoot, "stream-outbox.sqlite"),
    true,
    () => deviceStoreSecurity(true),
    true,
  );
  if (!opened) return 0;
  if (!opened.ok) return null;
  try {
    const db = opened.handle.value;
    const saved = db.get("SELECT origin,project FROM destination");
    if (!saved) return null;
    if (saved.origin !== binding.origin || saved.project !== binding.project)
      return 0;
    return Number(db.get("SELECT count(*) AS n FROM pending")?.n);
  } finally {
    await opened.handle.close();
  }
}
async function projectHome(root: string, deviceRoot: string) {
  const binding = inspect(() => readBinding(projectManifestRoot(root)));
  if (binding === undefined) return null;
  const expiresAt =
    binding &&
    inspect(
      () =>
        credentialStore(openCloudFiles({ deviceRoot }, undefined, {})).lookup(
          binding,
          -Infinity,
        )?.expiresAt ?? null,
    );
  return {
    project: binding?.project ?? "unreadable",
    reachable: "unknown",
    expiresAt,
    waiting: binding && (await waiting(deviceRoot, binding).catch(() => null)),
  };
}
const flag = (value: unknown) => (value ? "on" : "off");
export interface Overview {
  local: {
    name: string;
    role: string;
    build: import("../contract/mesh-status.ts").MeshStatus["forge"];
    listening: string;
    tools: string;
    configuration: string;
  };
  home: {
    project: string;
    reachable: string;
    expiresAt: string | null;
    waiting: number | null;
  } | null;
  peers: {
    name: string;
    status: string;
    files: string;
    tools: string;
    settings: string;
    build: import("../contract/mesh-status.ts").MeshStatus["forge"] | null;
  }[];
  next: string[];
}
export async function overview(
  { root, deviceRoot }: { root: string; deviceRoot: string },
  parent: AbortSignal,
  deps: () => Promise<MeshNodeDeps>,
): Promise<Overview> {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(5000)]);
  const homeRead = projectHome(root, deviceRoot);
  const config = inspect(() => readMeshNodeConfig(deviceRoot));
  const key =
    config?.enabled && config.peers.length
      ? inspect(() => meshIdentity(deviceRoot).read())
      : undefined;
  const tools =
    inspect(() => flag(readMeshTools(deviceRoot, true)?.enabled)) ??
    "unreadable";
  const local = {
    name: config?.nodeId ?? "unknown",
    role: config?.role ?? "unknown",
    build: {
      version: buildIdentity.version,
      commit: buildIdentity.commit,
      modified: buildIdentity.dirty,
    },
    listening: config && !config.enabled ? "off" : "unknown",
    tools,
    configuration: config ? "readable" : "unreadable",
  };
  const peers = await Promise.all(
    (config?.peers ?? []).map(async ({ nodeId: name }) => {
      const shared = {
        name,
        files: flag(config?.files),
        settings: flag(config?.settings),
        tools,
      };
      const unknown = { ...shared, status: "unknown", build: null };
      if (!config || !key) return unknown;
      try {
        const options = await deps();
        if (!peerRoutes(config, name, options).length) return unknown;
        const { forge } = await askMeshStatus(
          config,
          name,
          key,
          options,
          signal,
        );
        return { ...shared, status: "up", build: forge };
      } catch (error) {
        return signal.aborted ||
          (error instanceof ForgeFailure &&
            error.error.code === "TRANSPORT_UNREACHABLE")
          ? { ...unknown, status: "unreachable" }
          : unknown;
      }
    }),
  );
  const home = await homeRead;
  parent.throwIfAborted();
  const next: string[] = [];
  if (config && !peers.length) next.push("forge mesh invite");
  const current = parseVersion(local.build.version);
  for (const peer of peers) {
    const version = peer.build && parseVersion(peer.build.version);
    if (
      current &&
      version &&
      compareVersions(version, current) < 0 &&
      /^[a-zA-Z0-9_.-]+$/.test(peer.name)
    ) {
      next.push("forge mesh status " + peer.name);
      if (next.length === 2) break;
    }
  }
  if (
    home?.waiting ||
    (home?.expiresAt && Date.parse(home.expiresAt) - Date.now() < 86400000)
  )
    next.push("forge remote status");
  return { local, home, peers, next: next.slice(0, 3) };
}
