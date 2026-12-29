import { createHash, type KeyObject } from "node:crypto";
import { ForgeFailure } from "../../contract/failure.ts";
import { digest as digestOf, refuse } from "../../core/trust/index.ts";
import type { Actor } from "../../generated/types.ts";
import { BlobError, type ArtifactStore } from "../../ports/artifact-store.ts";
import type { LocalState } from "../state.ts";
import type { OfferLookup } from "./answer.ts";
import type { Approval, OfferSource, Owner } from "./approval.ts";
import { ARTIFACT_BYTES, type ArtifactRequest } from "./format.ts";

const ACTOR: Actor = { kind: "agent", id: "forge-artifact-offers" };
const MAX_DEVICES = 64;
const WRITE_ATTEMPTS = 5;

type Records = NonNullable<LocalState["current"]>;
export interface ArtifactOffer extends ArtifactRequest {
  readonly key: string;
  readonly size: number;
  readonly devices: readonly string[];
}
interface Reader {
  readonly nodeId: string;
  readonly key: string;
  readonly approval: Approval;
}
interface SavedOffer extends Omit<ArtifactOffer, "devices"> {
  readonly devices: readonly Reader[];
}
export interface OfferRules {
  deviceKeys(): ReadonlyMap<string, string>;
  approvedSince(
    owner: Owner,
    from: OfferSource,
    signal: AbortSignal,
  ): Promise<number | undefined>;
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
    from?: OfferSource,
    checkActive?: () => void,
  ): BlockOffers;
  readonly lookup: OfferLookup;
}

export const deviceKey = (key: KeyObject): string =>
  digestOf(key.export({ format: "der", type: "spki" }));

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
  rules: OfferRules,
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
  function change<T extends SavedOffer | "delete" | undefined>(
    saved: Records,
    owner: Owner,
    digest: string,
    checkActive: (() => void) | undefined,
    next: (now?: SavedOffer) => T,
  ): T {
    const records = recordsOf(owner);
    const guard = () => {
      checkActive?.();
      return true;
    };
    for (let attempt = 1; ; attempt++) {
      const row = saved.get(records, digest);
      const value = next(row?.value as SavedOffer | undefined);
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
    saved.list(recordsOf(owner)).map((row) => row.value as SavedOffer);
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
  function standing(owner: Owner, signal: AbortSignal) {
    const checked = new Map<string, number | undefined>();
    let keys: ReadonlyMap<string, string> | undefined;
    return async ({ nodeId, key, approval }: Reader): Promise<boolean> => {
      try {
        keys ??= rules.deviceKeys();
        if (keys.get(nodeId) !== key) return false;
        const { root, block, since } = approval;
        const id = JSON.stringify([root, block]);
        if (!checked.has(id))
          checked.set(id, await rules.approvedSince(owner, approval, signal));
        return checked.get(id) === since;
      } catch {
        signal.throwIfAborted();
        return false;
      }
    };
  }
  async function readable(
    owner: Owner,
    offers: readonly SavedOffer[],
    signal: AbortSignal,
  ): Promise<ArtifactOffer[]> {
    const stands = standing(owner, signal);
    const shown: ArtifactOffer[] = [];
    for (const offer of offers) {
      const devices: string[] = [];
      for (const reader of offer.devices)
        if (await stands(reader)) devices.push(reader.nodeId);
      if (devices.length > 0) shown.push({ ...offer, devices });
    }
    return shown;
  }
  return {
    forBlock: (owner, signal, from, checkActive) => ({
      async offer(digest, key, devices) {
        if (devices.length === 0 || devices.some((id) => !id.trim()))
          refuse(
            "INPUT_INVALID",
            "Name each device that may read the artifact",
          );
        const keys = rules.deviceKeys();
        const unknown = devices.find((id) => !keys.has(id));
        if (unknown !== undefined)
          refuse(
            "INPUT_INVALID",
            `This device does not know a device named ${JSON.stringify(unknown)}, so nothing was offered`,
          );
        const since = from && (await rules.approvedSince(owner, from, signal));
        if (!from || since === undefined)
          refuse(
            "GRANT_REQUIRED",
            "This block's permission to share could not be confirmed, so nothing was offered",
          );
        const approval = { root: from.root, block: from.block, since };
        const options = {
          maxBytes: ARTIFACT_BYTES,
          expectedDigest: digest,
          signal,
        };
        const store = storeOf(owner);
        const { size } = await store.get(key, options).catch(unreadable);
        checkActive?.();
        const { namespace, project } = owner;
        const offer = await hold(signal, async (saved) => {
          const made = change(saved, owner, digest, checkActive, (now) => {
            const all = (now?.devices ?? []).filter(
              (reader) =>
                reader.key &&
                keys.get(reader.nodeId) === reader.key &&
                !devices.includes(reader.nodeId),
            );
            for (const nodeId of new Set(devices))
              all.push({ nodeId, key: keys.get(nodeId)!, approval });
            if (all.length > MAX_DEVICES)
              refuse(
                "LIMIT_EXCEEDED",
                "An artifact can be offered to 64 devices",
              );
            all.sort((a, b) => (a.nodeId < b.nodeId ? -1 : 1));
            return { namespace, project, digest, key, size, devices: all };
          });
          if (!(await store.stat(key).catch(() => undefined))) {
            withdrawKeyOf(saved, owner)(key);
            unreadable(new BlobError("BLOB_MISSING"));
          }
          return made;
        });
        const saved = {
          ...offer,
          devices: offer.devices.map(({ nodeId }) => nodeId),
        };
        const [shown] = await readable(owner, [offer], signal).catch(() => [
          saved,
        ]);
        return shown ?? { ...offer, devices: [] };
      },
      async withdraw(digest, device) {
        const done = await hold(signal, (saved) =>
          change(saved, owner, digest, checkActive, (now) => {
            if (!now) return undefined;
            if (device === undefined) return "delete";
            const devices = now.devices.filter(
              ({ nodeId }) => nodeId !== device,
            );
            if (devices.length === now.devices.length) return undefined;
            return devices.length === 0 ? "delete" : { ...now, devices };
          }),
        );
        return done !== undefined;
      },
      whileHeld: (use) =>
        hold(signal, (saved) => use(withdrawKeyOf(saved, owner))),
      list: async () => {
        const saved = await read(signal, (records) => listed(records, owner));
        return readable(owner, saved ?? [], signal);
      },
    }),
    async lookup(asked, { nodeId, publicKey }, signal) {
      const row = await read(signal, (saved) =>
        saved.get(recordsOf(asked), asked.digest),
      );
      const offer = row?.value as SavedOffer | undefined;
      const reader = offer?.devices.find((each) => each.nodeId === nodeId);
      if (!offer || reader?.key !== deviceKey(publicKey)) return undefined;
      if (!(await standing(asked, signal)(reader))) return undefined;
      return { store: storeOf(asked), key: offer.key };
    },
  };
}
