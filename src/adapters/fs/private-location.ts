import { join, resolve } from "node:path";

export type PrivateLocation = string | { readonly deviceRoot: string };

export function deviceRootOverride(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const value = env.FORGE_DEVICE_ROOT;
  return value === undefined || value.trim().length === 0 ? undefined : value;
}

export function privateLocation(
  env: Readonly<Record<string, string | undefined>>,
  home: string | undefined = env.HOME ?? env.USERPROFILE,
): PrivateLocation | undefined {
  const override = deviceRootOverride(env);
  return override === undefined ? home : { deviceRoot: resolve(override) };
}

export function privateRoot(location: PrivateLocation): string {
  return typeof location === "string"
    ? join(location, ".forge")
    : location.deviceRoot;
}
