import { randomUUID } from "node:crypto";
import type { StateOwner } from "../../core/state/index.ts";
import { digest as digestOf, refuse } from "../../core/trust/index.ts";
import type { Actor, Artifact, StateRecord } from "../../generated/types.ts";
import type { ArtifactStore } from "../../ports/artifact-store.ts";
import type { Classification } from "../check/receipt-statement/types.ts";

export const ARTIFACT_NAMESPACE = "~builtin/artifact";
export const MAX_ARTIFACT_BYTES: number = 32 * 1024 * 1024;
const ENGINE = "folder";

export interface ArtifactRow {
  readonly id: string;
  readonly descriptor: Artifact;
  readonly state: "pending" | "verified" | "gc-pending";
  readonly classification: Classification;
  readonly storageKey: string;
  readonly engine: string;
  readonly createdAt: string;
}

interface Scope {
  readonly project: string;
  readonly actor: Actor;
  readonly signal?: AbortSignal | undefined;
}

const rowOf = (record: StateRecord) => record.value as ArtifactRow;

export function artifactRecords(
  owner: Pick<StateOwner, "get" | "put">,
  store: ArtifactStore,
  { project, actor, signal }: Scope,
): {
  put(
    bytes: Uint8Array,
    about: Pick<ArtifactRow, "classification"> &
      Record<"name" | "mediaType", string>,
  ): Promise<{ row: ArtifactRow; created: boolean }>;
} {
  const prefix = `artifact/${project}/`;
  const find = (id: string) => {
    const record = owner.get(ARTIFACT_NAMESPACE, prefix + id);
    if (record && rowOf(record).engine !== ENGINE)
      refuse("UNAVAILABLE", "A newer Forge stored this artifact.");
    return record;
  };
  const write = (row: ArtifactRow, expectRevision: number) =>
    owner.put(ARTIFACT_NAMESPACE, prefix + row.id, row, actor, {
      expectRevision,
    });
  return {
    async put(bytes, { name, mediaType, classification }) {
      const digest = digestOf(bytes);
      const id = `art-${digestOf(`${project}\n${digest}`).slice(7, 39)}`;
      const record =
        find(id) ??
        write(
          {
            id,
            descriptor: {
              mediaType,
              digest,
              size: bytes.length,
              annotations: { name },
            },
            state: "pending",
            classification,
            storageKey: randomUUID(),
            engine: ENGINE,
            createdAt: new Date().toISOString(),
          },
          0,
        );
      const row = rowOf(record);
      const options = {
        maxBytes: bytes.length,
        expectedDigest: digest,
        ...(signal && { signal }),
      };
      await store.put(row.storageKey, bytes, options);
      await store.get(row.storageKey, options);
      if (row.state === "verified") return { row, created: false };
      const verified: ArtifactRow = { ...row, state: "verified" };
      write(verified, record.revision);
      return { row: verified, created: true };
    },
  };
}
