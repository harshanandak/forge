import { createHash } from "node:crypto";

type BlobCode =
  | "BLOB_BATCH_LIMIT"
  | "BLOB_INVALID_RANGE"
  | "BLOB_MISSING"
  | "BLOB_DIGEST_MISMATCH"
  | "BLOB_TOO_LARGE"
  | "BLOB_UPLOAD_INTERRUPTED"
  | "BLOB_UNAVAILABLE";

export class BlobError extends Error {
  readonly code: BlobCode;
  constructor(code: BlobCode) {
    super(code);
    this.code = code;
  }
}

export interface ReadOptions {
  maxBytes: number;
  range?: { start: number; end: number };
  expectedDigest?: string;
  signal?: AbortSignal;
}

export interface PutOptions extends Omit<ReadOptions, "range"> {
  expectedDigest: string;
  maxBytes: number;
  beforePublish?: () => void;
}

export type BlobInput = Uint8Array | AsyncIterable<Uint8Array>;
export interface ArtifactStore {
  put(
    key: string,
    input: BlobInput,
    options: PutOptions,
  ): Promise<{ digest: string; size: number; created: boolean }>;
  get(
    key: string,
    options: ReadOptions,
  ): Promise<{ size: number; body: Uint8Array }>;
  stat(key: string): Promise<BlobStat | undefined>;
  batchStat(keys: readonly string[]): Promise<Map<string, BlobStat>>;
  presign?(key: string, expiresInSeconds: number): Promise<string>;
  delete(key: string, beforeDelete?: () => void): Promise<boolean>;
}

interface BlobStat {
  key: string;
  size: number;
}
export async function batchStat(
  keys: readonly string[],
  stat: ArtifactStore["stat"],
): Promise<Map<string, BlobStat>> {
  if (keys.length > 100) throw new BlobError("BLOB_BATCH_LIMIT");
  const result = new Map<string, BlobStat>();
  for (const key of keys) {
    const entry = await stat(key);
    if (entry) result.set(key, entry);
  }
  return result;
}
export function checkRead(size: number, options: ReadOptions): void {
  if (!Number.isSafeInteger(options?.maxBytes) || size > options.maxBytes)
    throw new BlobError("BLOB_TOO_LARGE");
  const r = options.range;
  if (
    r !== undefined &&
    (!Number.isSafeInteger(r?.start) ||
      !Number.isSafeInteger(r.end) ||
      r.start < 0 ||
      r.start >= r.end ||
      r.end > size)
  )
    throw new BlobError("BLOB_INVALID_RANGE");
}
export function checkKey(key: string): void {
  if (
    typeof key !== "string" ||
    key.length !== 36 ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
      key,
    )
  )
    throw new BlobError("BLOB_UNAVAILABLE");
}

export function checkedBody(
  body: Uint8Array,
  options: ReadOptions,
): { body: Uint8Array; size: number } {
  if (options.signal?.aborted) throw new BlobError("BLOB_UNAVAILABLE");
  if (
    options.expectedDigest !== undefined &&
    options.expectedDigest !==
      "sha256:" + createHash("sha256").update(body).digest("hex")
  )
    throw new BlobError("BLOB_DIGEST_MISMATCH");
  if (options.range)
    body = body.subarray(options.range.start, options.range.end);
  return { body, size: body.length };
}

export async function receiveBlob(
  input: BlobInput,
  options: PutOptions,
  write: (chunk: Buffer) => void,
): Promise<{ digest: string; size: number }> {
  const { signal, maxBytes, expectedDigest } = options;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
    throw new BlobError("BLOB_TOO_LARGE");
  const hash = createHash("sha256");
  let size = 0;
  const interrupted = new BlobError("BLOB_UPLOAD_INTERRUPTED");
  let abort = () => {};
  const cancellation = new Promise<never>((_, reject) => {
    abort = () => reject(interrupted);
  });
  if (signal?.aborted) throw interrupted;
  signal?.addEventListener("abort", abort, { once: true });
  let close: (() => unknown) | undefined;
  try {
    const iterator =
      input instanceof Uint8Array
        ? [input].values()
        : input[Symbol.asyncIterator]();
    close = () => iterator.return?.();
    const chunks = async () => {
      while (true) {
        const next = await iterator.next();
        if (next.done) {
          close = undefined;
          return;
        }
        const chunk = next.value;
        if (signal?.aborted) throw interrupted;
        if (!(chunk instanceof Uint8Array)) throw interrupted;
        size += chunk.length;
        if (size > maxBytes) throw new BlobError("BLOB_TOO_LARGE");
        const bytes = Buffer.from(chunk);
        hash.update(bytes);
        write(bytes);
      }
    };
    await Promise.race([chunks(), cancellation]);
    if (signal?.aborted) throw interrupted;
    const digest = "sha256:" + hash.digest("hex");
    if (digest !== expectedDigest) throw new BlobError("BLOB_DIGEST_MISMATCH");
    return { digest, size };
  } catch (error) {
    throw error instanceof BlobError ? error : interrupted;
  } finally {
    signal?.removeEventListener("abort", abort);
    if (close) void Promise.try(close).catch(() => undefined);
  }
}
