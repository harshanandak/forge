import {
  deviceRootOverride,
  privateLocation,
  privateRoot,
} from "../adapters/fs/private-location.ts";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { createProcessHandoff } from "../adapters/process/handoff.ts";
import type { ProcessHandoffPort } from "../ports/process-handoff.ts";
import type { ReplyCacheKey } from "../ports/reply-cache.ts";
import type { ReplyCacheSession } from "./cloud-replica.ts";

export const CLOUD_REPLY_REFRESH_ENV = "FORGE_CLOUD_REPLY_REFRESH";
export const CLOUD_REPLY_REFRESH_DISABLE_ENV =
  "FORGE_CLOUD_REPLY_REFRESH_DISABLE";
export const CLOUD_REPLY_REFRESH_RESPAWN_MS = 10_000;
export const CLOUD_REPLY_REFRESH_SPAWN_META =
  "cloud_reply_refresher_spawned_at";
export const CLOUD_REPLY_REFRESH_BASELINE_WASM_ARGS: readonly string[] = [
  "--no-wasm-dynamic-tiering",
  "--no-wasm-tier-up",
];
export const CLOUD_REPLY_REFRESH_DEVICE: RegExp = /^[^\s/\\]{1,256}$/;

const recentSpawns = new Map<string, number>();

const withinRespawnInterval = (at: number, now: number): boolean => {
  const elapsed = now - at;
  return elapsed >= 0 && elapsed < CLOUD_REPLY_REFRESH_RESPAWN_MS;
};

const INHERITED_ENV = [
  "PATH",
  "PATHEXT",
  "SystemRoot",
  "WINDIR",
  "ComSpec",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "FORGE_HOME",
  "FORGE_DEVICE_ROOT",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "NODE_EXTRA_CA_CERTS",
  "FORGE_SECRET_PLUGIN",
  "FORGE_ENCRYPTION_KEY",
  "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
] as const;

export interface CloudReplyRefresherProject {
  readonly identity: string;
  readonly project: string;
}

export interface CloudReplyRefresherConfig {
  readonly origin: string;
  readonly home: string;
  readonly device: string;
  readonly projects: readonly CloudReplyRefresherProject[];
}

export interface CloudReplyRefresherLaunchOptions {
  readonly handoff?: ProcessHandoffPort;
  readonly executable?: string;
  readonly entrypoint?: string;
  readonly now?: () => number;
}

export interface CloudReplyRefresherStartOptions extends CloudReplyRefresherLaunchOptions {
  readonly key: ReplyCacheKey;
  readonly projects?: readonly ReplyCacheKey[];
  readonly home: string;
  readonly device: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly session?: Pick<ReplyCacheSession, "readMeta" | "writeMeta">;
}

export function cloudReplyRefresherEntrypoint(): string {
  const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
  return fileURLToPath(
    new URL(`../../bin/cloud-reply-refresher.${extension}`, import.meta.url),
  );
}

export function cloudReplyRefresherEnvironment(
  config: CloudReplyRefresherConfig,
  source: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of INHERITED_ENV) {
    const value = source[name];
    if (value !== undefined) env[name] = value;
  }
  if (deviceRootOverride(source) !== undefined)
    env.FORGE_DEVICE_ROOT = privateRoot(privateLocation(source)!);
  else delete env.FORGE_DEVICE_ROOT;
  env[CLOUD_REPLY_REFRESH_ENV] = JSON.stringify({
    schema: 2,
    origin: config.origin,
    home: config.home,
    device: config.device,
    projects: config.projects.map((project) => ({
      identity: project.identity,
      project: project.project,
    })),
  });
  return env;
}

export function startCloudReplyRefresher(
  options: CloudReplyRefresherStartOptions,
): boolean {
  return launchRefresher(options) !== undefined;
}

export function launchRefresher(
  options: CloudReplyRefresherStartOptions,
): Promise<boolean> | undefined {
  if (
    !isAbsolute(options.home) ||
    !CLOUD_REPLY_REFRESH_DEVICE.test(options.device)
  )
    return;
  const now = (options.now ?? Date.now)();
  const memoryKey = [
    privateRoot(privateLocation(options.env, options.home)!),
    options.key.origin,
  ].join("\0");
  const recent = options.session && recentSpawns.get(memoryKey);
  if (recent !== undefined && withinRespawnInterval(recent, now)) return;
  const previous = options.session?.readMeta(CLOUD_REPLY_REFRESH_SPAWN_META);
  if (
    previous !== undefined &&
    previous > 0 &&
    withinRespawnInterval(previous, now)
  )
    return;
  if (
    options.session &&
    !options.session.writeMeta(CLOUD_REPLY_REFRESH_SPAWN_META, now)
  )
    return;
  recentSpawns.set(memoryKey, now);
  const executable = {
    kind: "resolved" as const,
    path: options.executable ?? process.execPath,
  };
  const handoff = options.handoff ?? createProcessHandoff();
  const offered = (options.projects ?? [options.key]).filter(
    (candidate) => candidate.origin === options.key.origin,
  );
  const config: CloudReplyRefresherConfig = {
    origin: options.key.origin,
    home: options.home,
    device: options.device,
    projects: (offered.length > 0 ? offered : [options.key]).map(
      ({ identity, project }) => ({ identity, project }),
    ),
  };
  try {
    return handoff
      .start(
        executable,
        [
          ...CLOUD_REPLY_REFRESH_BASELINE_WASM_ARGS,
          options.entrypoint ?? cloudReplyRefresherEntrypoint(),
        ],
        {
          cwd: options.cwd,
          env: cloudReplyRefresherEnvironment(config, options.env),
        },
      )
      .then(
        () => true,
        () => false,
      );
  } catch {
    return;
  }
}
