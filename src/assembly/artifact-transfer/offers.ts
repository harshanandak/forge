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
type Records = NonNullable<LocalState["current"]>;
export interface ArtifactOffer extends ArtifactRequest {
  readonly key: string;
  readonly size: number;
  readonly devices: readonly string[];
}
export type WithdrawKey = (key: string, beforeChange?: () => void) => boolean;
export interface BlockOffers {
  offer(
    digest: string,
    key: string,
    devices: readonly string[],
  ): Promise<ArtifactOffer>;
  withdraw(digest: string, device?: string): Promise<boolean>;
  whileHeld<T>(use: (withdrawKey: WithdrawKey) => Promise<T>): Promise<T>;
  list(): Promise<readonly ArtifactOffer[]>;
}
export interface ArtifactOffers {
  forBlock(
    owner: Owner,
    signal: AbortSignal,
    checkActive?: () => void,
  ): BlockOffers;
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
  async function hold<T>(
    signal: AbortSignal,
    use: (saved: Records) => T | Promise<T>,
  ): Promise<T> {
    const lease = await state.acquire(true, signal);
    try {
      return await use(lease.value!);
    } finally {
      await lease.close();
    }
  }
  function change<T extends ArtifactOffer | "delete" | undefined>(
    saved: Records,
    owner: Owner,
    digest: string,
    checkActive: (() => void) | undefined,
    next: (now?: ArtifactOffer) => T,
  ): T {
    const records = recordsOf(owner);
    const guard = () => {
      checkActive?.();
      return true;
    };
    for (let attempt = 1; ; attempt++) {
      const row = saved.get(records, digest);
      const value = next(row?.value as ArtifactOffer | undefined);
      if (!value) return value;
      const options = { expectRevision: row?.revision ?? 0, guard };
      checkActive?.();
      try {
        if (value === "delete") saved.delete(records, digest, ACTOR, options);
        else saved.put(records, digest, value, ACTOR, options);
        return value;
      } catch (error) {
        const raced =
          error instanceof ForgeFailure &&
          error.error.code === "REVISION_CONFLICT";
        if (!raced || attempt === WRITE_ATTEMPTS) throw error;
      }
    }
  }
  async function read<T>(
    signal: AbortSignal,
    use: (saved: Records) => T,
  ): Promise<T | undefined> {
    const lease = await state.acquire(false, signal);
    try {
      return lease.value && use(lease.value);
    } finally {
      await lease.close();
    }
  }
  const listed = (saved: Records, owner: Owner) =>
    saved.list(recordsOf(owner)).map((row) => row.value as ArtifactOffer);
  const withdrawKeyOf =
    (saved: Records, owner: Owner): WithdrawKey =>
    (key, beforeChange) => {
      let withdrew = false;
      for (const { digest } of listed(saved, owner).filter(
        (offer) => offer.key === key,
      ))
        if (
          change(saved, owner, digest, undefined, (now) => {
            if (now?.key !== key) return undefined;
            beforeChange?.();
            return "delete";
          })
        )
          withdrew = true;
      return withdrew;
    };
  return {
    forBlock: (owner, signal, checkActive) => ({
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
        checkActive?.();
        const { namespace, project } = owner;
        return await hold(signal, async (saved) => {
          const offer = change(saved, owner, digest, checkActive, (now) => {
            const all = [...new Set([...(now?.devices ?? []), ...devices])];
            if (all.length > MAX_DEVICES)
              refuse(
                "LIMIT_EXCEEDED",
                "An artifact can be offered to 64 devices",
              );
            all.sort();
            return { namespace, project, digest, key, size, devices: all };
          });
          if (!(await store.stat(key).catch(() => undefined))) {
            withdrawKeyOf(saved, owner)(key);
            unreadable(new BlobError("BLOB_MISSING"));
          }
          return offer;
        });
      },
      async withdraw(digest, device) {
        const done = await hold(signal, (saved) =>
          change(saved, owner, digest, checkActive, (now) => {
            if (!now) return undefined;
            if (device === undefined) return "delete";
            const devices = now.devices.filter((id) => id !== device);
            if (devices.length === now.devices.length) return undefined;
            return devices.length === 0 ? "delete" : { ...now, devices };
          }),
        );
        return done !== undefined;
      },
      whileHeld: (use) =>
        hold(signal, (saved) => use(withdrawKeyOf(saved, owner))),
      list: async () =>
        (await read(signal, (saved) => listed(saved, owner))) ?? [],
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
