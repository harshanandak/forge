import type { KeyObject } from "node:crypto";
import { BlobError, type ArtifactStore } from "../../ports/artifact-store.ts";
import {
  ARTIFACT_BYTES,
  readRequest,
  writePiece,
  writeRefusal,
  type ArtifactRequest,
} from "./format.ts";

const OPEN_REQUESTS = 16;
const OPEN_PER_CALLER = 4;
const ANSWER_MS = 20_000;

export interface OfferedArtifact {
  readonly store: Pick<ArtifactStore, "get">;
  readonly key: string;
}
export interface VerifiedDevice {
  readonly nodeId: string;
  readonly publicKey: KeyObject;
}
export type OfferLookup = (
  asked: ArtifactRequest,
  device: VerifiedDevice,
  signal: AbortSignal,
) => Promise<OfferedArtifact | undefined>;

export function answerArtifactRequests(
  offered: OfferLookup,
  timeoutMs: number = ANSWER_MS,
): (
  request: Uint8Array,
  device: VerifiedDevice,
  signal: AbortSignal,
) => Promise<Uint8Array> {
  const open = new Set<{ readonly caller: string }>();
  let previous: Promise<unknown> = Promise.resolve();

  async function answer(
    asked: ArtifactRequest,
    position: number,
    device: VerifiedDevice,
    signal: AbortSignal,
  ): Promise<Uint8Array> {
    signal.throwIfAborted();
    const found = await offered(asked, device, signal);
    if (!found) return writeRefusal("not-offered");
    const expectedDigest = asked.digest;
    const options = { maxBytes: ARTIFACT_BYTES, expectedDigest, signal };
    const { body } = await found.store.get(found.key, options);
    signal.throwIfAborted();
    if (position > 0 && position >= body.length)
      throw new Error("Invalid artifact request");
    return writePiece(expectedDigest, body, position);
  }

  return async (request, device, signal) => {
    const read = readRequest(request);
    if (!read) throw new Error("Invalid artifact request");
    const { nodeId: caller } = device;
    const mine = [...open].filter((each) => each.caller === caller);
    if (open.size >= OPEN_REQUESTS || mine.length >= OPEN_PER_CALLER)
      return writeRefusal("busy");
    const slot = { caller };
    open.add(slot);
    const limit = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    const turn = previous.then(() =>
      answer(read.asked, read.position, device, limit),
    );
    previous = turn.then(
      () => undefined,
      () => undefined,
    );
    try {
      return await turn;
    } catch (error) {
      signal.throwIfAborted();
      if (limit.aborted) return writeRefusal("busy");
      if (!(error instanceof BlobError)) throw error;
      return writeRefusal(
        error.code === "BLOB_TOO_LARGE" ? "too-large" : "unusable",
      );
    } finally {
      open.delete(slot);
    }
  };
}
