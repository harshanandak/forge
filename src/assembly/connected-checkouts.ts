import type { DeviceFiles } from "../ports/device-files.ts";
import { realpath } from "../adapters/fs/index.ts";
import { readRemovableBinding, type CloudBinding } from "./cloud-profile.ts";

const CHECKOUTS_FILE = "connected-checkouts.json";

type Login = Pick<CloudBinding, "origin" | "identity">;

function recorded(files: DeviceFiles): readonly string[] | undefined {
  try {
    const text = files.read(CHECKOUTS_FILE);
    if (text === undefined) return [];
    const value = JSON.parse(text) as {
      readonly schema?: unknown;
      readonly checkouts?: unknown;
    } | null;
    return value?.schema === 1 &&
      Array.isArray(value.checkouts) &&
      value.checkouts.every((path) => typeof path === "string")
      ? value.checkouts
      : undefined;
  } catch {
    return undefined;
  }
}

function boundTo(checkout: string): CloudBinding | undefined {
  try {
    return readRemovableBinding(checkout)?.binding;
  } catch {
    return undefined;
  }
}

export function recordCheckout(files: DeviceFiles, root: string): void {
  const own = realpath(root);
  const others = (recorded(files) ?? []).filter(
    (path) => path !== own && boundTo(path) !== undefined,
  );
  const checkouts = [...others, own];
  files.write(
    CHECKOUTS_FILE,
    `${JSON.stringify({ schema: 1, checkouts }, null, 2)}\n`,
  );
}

export function usedByOtherCheckout(
  files: DeviceFiles,
  root: string,
  login: Login,
): boolean {
  const own = realpath(root);
  const checkouts = recorded(files);
  return (
    checkouts === undefined ||
    checkouts.some((path) => {
      const binding = path === own ? undefined : boundTo(path);
      return (
        binding?.origin === login.origin && binding.identity === login.identity
      );
    })
  );
}
