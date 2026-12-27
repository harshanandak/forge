import {
  BlobError,
  batchStat,
  checkRead,
  checkedBody,
  checkKey,
  receiveBlob,
  type ArtifactStore,
} from "../../../src/ports/artifact-store.ts";

export function memory() {
  const files = new Map<string, Uint8Array>();
  const store: ArtifactStore = {
    async put(key, input, options) {
      checkKey(key);
      const parts: Buffer[] = [];
      const result = await receiveBlob(input, options, (part) =>
        parts.push(part),
      );
      const existing = files.get(key);
      if (existing) checkedBody(existing, options);
      else files.set(key, Buffer.concat(parts));
      return { ...result, created: !existing };
    },
    async stat(key) {
      checkKey(key);
      const body = files.get(key);
      return Promise.resolve(body ? { key, size: body.length } : undefined);
    },
    batchStat(keys) {
      return batchStat(keys, (key) => store.stat(key));
    },
    async get(key, options) {
      checkKey(key);
      const body = files.get(key);
      if (!body) throw new BlobError("BLOB_MISSING");
      checkRead(body.length, options);
      return Promise.resolve(checkedBody(Uint8Array.from(body), options));
    },
    async delete(key, beforeDelete) {
      checkKey(key);
      if (files.has(key)) beforeDelete?.();
      return Promise.resolve(files.delete(key));
    },
  };
  return {
    store,
    change: (key: string) => files.set(key, new Uint8Array([9])),
    names: () => Array.from(files.keys()),
    close: () => files.clear(),
  };
}
