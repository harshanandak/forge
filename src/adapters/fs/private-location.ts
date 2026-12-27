import { join, resolve } from "node:path";
import { envValue } from "../../contract/env-value.ts";
import type { PrivateLocation } from "../../ports/device-files.ts";

export type { PrivateLocation };

type Environment = Readonly<Record<string, string | undefined>>;

export function deviceRootOverride(
  env: Environment,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const value = envValue(env, "FORGE_DEVICE_ROOT", platform);
  return value === undefined || value.trim().length === 0 ? undefined : value;
}

export function privateLocation(
  env: Environment,
  home: string | undefined = env.HOME ?? env.USERPROFILE,
): PrivateLocation | undefined {
  const override = deviceRootOverride(env);
  return override === undefined ? home : { deviceRoot: resolve(override) };
}

export function homeOrDeviceRoot(env: Environment): string | undefined {
  const home = env.HOME ?? env.USERPROFILE;
  if (home !== undefined) return home;
  const override = deviceRootOverride(env);
  return override === undefined ? undefined : resolve(override);
}

export function privateRoot(location: PrivateLocation): string {
  return typeof location === "string"
    ? join(location, ".forge")
    : location.deviceRoot;
}
