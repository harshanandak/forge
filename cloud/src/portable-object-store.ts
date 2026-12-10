import type { PortableObjectStore } from "./v3-store.ts";

interface PortableBinding {
  put(key: string, bytes: Uint8Array): Promise<unknown>;
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
}

export function portableObjectStore(
  env: unknown,
): PortableObjectStore | undefined {
  const binding = (env ?? {}) as { FORGE_V3_PORTABLE_R2?: unknown };
  const candidate = binding.FORGE_V3_PORTABLE_R2 as PortableBinding | undefined;
  if (candidate === undefined || candidate === null) return undefined;
  if (
    typeof candidate.put !== "function" ||
    typeof candidate.get !== "function"
  )
    throw new TypeError("FORGE_V3_PORTABLE_R2 must be an R2 bucket binding");
  return {
    async put(key, bytes) {
      await candidate.put(key, bytes);
    },
    async get(key) {
      const object = await candidate.get(key);
      if (object === null) return null;
      return new Uint8Array(await object.arrayBuffer());
    },
  };
}
