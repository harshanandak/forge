import { randomUUID } from "node:crypto";
import { ForgeFailure } from "../../contract/failure.ts";
import { digest as digestOf, refuse } from "../../core/trust/index.ts";
import { BlobError, type ArtifactStore } from "../../ports/artifact-store.ts";
import {
  ARTIFACT_BYTES,
  PIECE_BYTES,
  readReply,
  readRequest,
  REFUSALS,
  writeRequest,
  type ArtifactRequest,
} from "./format.ts";

const DOWNLOAD_MS = 120_000;

interface Inspected {
  readonly scanned: boolean;
  readonly personalData: boolean;
}
export interface ArtifactFetch extends ArtifactRequest {
  readonly exchange: (
    request: Uint8Array,
    signal: AbortSignal,
  ) => Promise<Uint8Array>;
  readonly store: Pick<ArtifactStore, "put" | "delete">;
  readonly refuseSecrets: (
    bytes: Uint8Array,
    checkActive: () => void,
  ) => Promise<Inspected>;
  readonly maxBytes?: number;
  readonly timeoutMs?: number;
}
export interface FetchedArtifact extends Inspected {
  readonly key: string;
  readonly digest: string;
  readonly size: number;
}

export class ArtifactCleanupFailure extends ForgeFailure {
  readonly key: string;

  constructor(code: string, what: string, key: string) {
    super({
      code,
      message: `${what} An unused copy may remain on this device under the key ${key}.`,
      retry: "never",
    });
    this.key = key;
  }
}

function fail(code: string, what: string, recoveryKey?: string): never {
  if (recoveryKey !== undefined)
    throw new ArtifactCleanupFailure(code, what, recoveryKey);
  return refuse(code, `${what} Nothing was stored.`);
}

export function refuseStoppedFetch(error: unknown, recoveryKey?: string): void {
  if (!(error instanceof ForgeFailure)) return;
  const { code } = error.error;
  if (code !== "SERVICE_EXPIRED" && code !== "INVOCATION_TIMEOUT") return;
  const message =
    code === "SERVICE_EXPIRED"
      ? "Invocation was cancelled"
      : "Invocation deadline exceeded";
  if (recoveryKey !== undefined)
    throw new ArtifactCleanupFailure(code, `${message}.`, recoveryKey);
  refuse(code, message);
}

async function download(asked: ArtifactFetch, signal: AbortSignal) {
  const { maxBytes = ARTIFACT_BYTES } = asked;
  const most = Math.min(maxBytes, ARTIFACT_BYTES);
  const pieces: Uint8Array[] = [];
  let at = 0;
  for (;;) {
    const bytes = await asked
      .exchange(writeRequest(asked, at), signal)
      .catch(() =>
        fail(
          "UNAVAILABLE",
          at === 0
            ? "The other device did not answer. It may be offline."
            : "The connection to the other device was lost during the download.",
        ),
      );
    const reply =
      readReply(bytes) ??
      fail(
        "VERIFY_FAILED",
        "The other device sent an answer Forge cannot read.",
      );
    if (reply.refused)
      return fail("UNAVAILABLE", `The other device ${REFUSALS[reply.refused]}`);
    const { digest, size, piece } = reply;
    if (!(size <= most))
      fail("LIMIT_EXCEEDED", `The other device ${REFUSALS["too-large"]}`);
    if (digest !== asked.digest)
      fail("VERIFY_FAILED", "The other device sent a different artifact.");
    at += piece.length;
    if (at > size)
      fail(
        "VERIFY_FAILED",
        "The other device sent more bytes than it announced.",
      );
    if (piece.length < PIECE_BYTES && at < size)
      fail("VERIFY_FAILED", "The other device stopped sending partway.");
    pieces.push(piece);
    if (at < size) continue;
    const body = Buffer.concat(pieces);
    if (digestOf(body) !== asked.digest)
      fail("VERIFY_FAILED", "The bytes received do not match their digest.");
    return body;
  }
}

export async function fetchArtifact(
  asked: ArtifactFetch,
  signal: AbortSignal,
): Promise<FetchedArtifact> {
  if (!readRequest(writeRequest(asked, 0)))
    refuse(
      "INPUT_INVALID",
      "A download needs a block namespace, a project id and a sha256 digest",
    );
  const { store, digest, timeoutMs = DOWNLOAD_MS } = asked;
  const limit = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  let key: string | undefined;
  try {
    const body = await download(asked, limit);
    const inspected = await asked.refuseSecrets(body, () =>
      limit.throwIfAborted(),
    );
    const options = {
      expectedDigest: digest,
      maxBytes: ARTIFACT_BYTES,
      signal: limit,
    };
    key = randomUUID();
    const { size } = await store.put(key, body, options);
    return { key, digest, size, ...inspected };
  } catch (error) {
    let recoveryKey: string | undefined;
    if (key !== undefined) {
      try {
        await store.delete(key);
      } catch {
        recoveryKey = key;
      }
    }
    if (signal.aborted)
      fail("INVOCATION_CANCELLED", "The download was cancelled.", recoveryKey);
    if (limit.aborted)
      fail("INVOCATION_TIMEOUT", "The download took too long.", recoveryKey);
    if (key !== undefined) refuseStoppedFetch(error, recoveryKey);
    if (key !== undefined || error instanceof BlobError)
      fail(
        "UNAVAILABLE",
        "This device could not store the artifact.",
        recoveryKey,
      );
    throw error;
  }
}
