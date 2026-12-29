import { exportV3Stream } from "../../cloud/src/v3-export.ts";

export function exportV3(...args: Parameters<typeof exportV3Stream>) {
  const { manifest, pin, pages, rootHash } = exportV3Stream(...args);
  return { manifest, pin, pages: [...pages], rootHash };
}
