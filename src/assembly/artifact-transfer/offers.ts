import { createHash } from "node:crypto";
import { ForgeFailure } from "../../contract/failure.ts";
import { refuse } from "../../core/trust/index.ts";
import type { Actor } from "../../generated/types.ts";
import { BlobError, type ArtifactStore } from "../../ports/artifact-store.ts";
import type { LocalState } from "../state.ts";
import type { OfferLookup } from "./answer.ts";
import { ARTIFACT_BYTES, type ArtifactRequest } from "./format.ts";

const ACTOR: Actor = { kind: "agent", id: "forge-artifact-offers" };
const MAX_DEVICES = 64;
const WRITE_ATTEMPTS = 5;

type Owner = Pick<ArtifactRequest, "namespace" | "project">;
export interface ArtifactOffer extends ArtifactRequest {
  readonly key: string;
  readonly size: number;
  readonly devices: readonly string[];
}
export interface BlockOffers {
  offer(
    digest: string,
    key: string,
    devices: readonly string[],
  ): Promise<ArtifactOffer>;
  withdraw(digest: string, device?: string): Promise<boolean>;
  withdrawKey(key: string): Promise<void>;
  list(): Promise<readonly ArtifactOffer[]>;
}
export interface ArtifactOffers {
  forBlock(owner: Owner, signal: AbortSignal): BlockOffers;
  readonly lookup: OfferLookup;
}

function recordsOf({ namespace, project }: Owner): string {
  const hash = createHash("sha256");
  hash.update(JSON.stringify([namespace, project]));
  return `~copy/artifact-offers/${hash.digest("hex")}`;
}

function unreadable(error: unknown): never {
  if (!(error instanceof BlobError)) throw error;
  if (error.code === "BLOB_TOO_LARGE")
    refuse("LIMIT_EXCEEDED", "Only artifacts of up to 16 MiB can be offered");
  return refuse(
    "UNAVAILABLE",
    "This device has no undamaged copy of the artifact, so it was not offered",
  );
}

export function createArtifactOffers(
  state: Pick<LocalState, "acquire">,
  storeOf: (owner: Owner) => Pick<ArtifactStore, "get" | "stat">,
): ArtifactOffers {
  async function change<T extends ArtifactOffer | "delete" | undefined>(
    owner: Owner,
    digest: string,
    signal: AbortSignal,
    next: (now?: ArtifactOffer) => T,
  ): Promise<T> {
    const records = recordsOf(owner);
    const lease = await state.acquire(true, signal);
    try {
      const saved = lease.value!;
      for (let attempt = 1; ; attempt++) {
        const row = saved.get(records, digest);
        const value = next(row?.value as ArtifactOffer | undefined);
        const expectRevision = row?.revision ?? 0;
        try {
          if (value === "delete")
            saved.delete(records, digest, ACTOR, { expectRevision });
          else if (value)
            saved.put(records, digest, value, ACTOR, { expectRevision });
          return value;
        } catch (error) {
          const raced =
            error instanceof ForgeFailure &&
            error.error.code === "REVISION_CONFLICT";
          if (!raced || attempt === WRITE_ATTEMPTS) throw error;
        }
      }
    } finally {
      await lease.close();
    }
  }
  async function read<T>(
    signal: AbortSignal,
    use: (saved: NonNullable<LocalState["current"]>) => T,
  ): Promise<T | undefined> {
    const lease = await state.acquire(false, signal);
    try {
      return lease.value && use(lease.value);
    } finally {
      await lease.close();
    }
  }
  async function list(owner: Owner, signal: AbortSignal) {
    const rows = await read(signal, (saved) => saved.list(recordsOf(owner)));
    return (rows ?? []).map((row) => row.value as ArtifactOffer);
  }
  async function withdrawKey(owner: Owner, key: string, signal: AbortSignal) {
    for (const offer of await list(owner, signal))
      if (offer.key === key)
        await change(owner, offer.digest, signal, (now) =>
          now?.key === key ? "delete" : undefined,
        );
  }
  return {
    forBlock: (owner, signal) => ({
      async offer(digest, key, devices) {
        if (devices.length === 0 || devices.some((id) => !id.trim()))
          refuse(
            "INPUT_INVALID",
            "Name each device that may read the artifact",
          );
        const options = {
          maxBytes: ARTIFACT_BYTES,
          expectedDigest: digest,
          signal,
        };
        const store = storeOf(owner);
        const { size } = await store.get(key, options).catch(unreadable);
        const { namespace, project } = owner;
        const offer = await change(owner, digest, signal, (now) => {
          const all = [...new Set([...(now?.devices ?? []), ...devices])];
          if (all.length > MAX_DEVICES)
            refuse(
              "LIMIT_EXCEEDED",
              "An artifact can be offered to 64 devices",
            );
          return { namespace, project, digest, key, size, devices: all.sort() };
        });
        if (!(await store.stat(key).catch(() => undefined))) {
          await withdrawKey(owner, key, signal);
          unreadable(new BlobError("BLOB_MISSING"));
        }
        return offer;
      },
      async withdraw(digest, device) {
        const done = await change(owner, digest, signal, (now) => {
          if (!now) return undefined;
          if (device === undefined) return "delete";
          const devices = now.devices.filter((id) => id !== device);
          if (devices.length === now.devices.length) return undefined;
          return devices.length === 0 ? "delete" : { ...now, devices };
        });
        return done !== undefined;
      },
      withdrawKey: (key) => withdrawKey(owner, key, signal),
      list: () => list(owner, signal),
    }),
    async lookup(asked, nodeId, signal) {
      const row = await read(signal, (saved) =>
        saved.get(recordsOf(asked), asked.digest),
      );
      const offer = row?.value as ArtifactOffer | undefined;
      if (!offer?.devices.includes(nodeId)) return undefined;
      return { store: storeOf(asked), key: offer.key };
    },
  };
}
