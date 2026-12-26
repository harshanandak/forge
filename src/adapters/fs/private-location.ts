import { join, resolve } from "node:path";

export type PrivateLocation = string | { readonly deviceRoot: string };

export function privateLocation(
  env: Readonly<Record<string, string | undefined>>,
  home: string | undefined = env.HOME ?? env.USERPROFILE,
): PrivateLocation | undefined {
  return env.FORGE_DEVICE_ROOT === undefined
    ? home
    : { deviceRoot: resolve(env.FORGE_DEVICE_ROOT) };
}

export function privateRoot(location: PrivateLocation): string {
  return typeof location === "string"
    ? join(location, ".forge")
    : location.deviceRoot;
}
