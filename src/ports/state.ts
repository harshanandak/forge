// forge.state@1: the outside-block door to the single state owner. A block gets records in its own
// namespace, with revisions and events; never SQL and never another block's namespace.
import type { StateEvent, StateRecord } from "../generated/types.ts";
import type { Caller, Warning } from "../generated/types.ts";

export interface PutOptions {
  /** The revision the caller last read; 0 means the key must not exist yet. */
  readonly expectRevision: number;
}

export interface BatchEntry extends PutOptions {
  readonly key: string;
  readonly value: unknown;
}

export interface StateClient {
  get(key: string): StateRecord | undefined;
  /** A stale expectRevision throws a ForgeFailure carrying REVISION_CONFLICT and the current revision. */
  put(key: string, value: unknown, options: PutOptions): StateRecord;
  list(prefix?: string): readonly StateRecord[];
  events(key?: string): readonly StateEvent[];
}

export interface BatchOptions {
  /**
   * Revisions of records the batch depends on, including ones it does not write; 0 asserts a key
   * stays absent. Checked with the entries' own expectRevision, inside the same transaction: any
   * mismatch fails the whole batch.
   */
  readonly readSet?: readonly {
    readonly key: string;
    readonly expectRevision: number;
  }[];
}

export interface DeleteOptions extends PutOptions, BatchOptions {}

export interface HistoryOptions {
  /** The record key whose events to read. */
  readonly key: string;
  /** Events to read at most, from 1 to 1000. */
  readonly limit: number;
  /** Only events with a revision below this one: the cursor for the next, older page. */
  readonly before?: number;
}

export interface RangeOptions {
  /** Smallest key to read, inclusive. */
  readonly from?: string;
  /** Keys at or after this are not read, exclusive. */
  readonly to?: string;
  /** Records to read at most, from 1 to 1000. */
  readonly limit: number;
  readonly descending?: boolean;
}

/**
 * A client that can write several records atomically and read one bounded page of keys.
 * `putMany`: all entries commit in one transaction or none does, and the store syncs once, not once
 * per record. Every entry carries its own expectRevision, a stale one fails the whole batch, and
 * keys must be distinct. `listRange`: reads at most `limit` records from a key range, in key order
 * or reverse, without loading the rest of the namespace. `history`: reads at most `limit` events of
 * one key, newest first, without scanning the event log.
 */
export interface ExtendedStateClient extends StateClient {
  withWriter?<T>(body: () => T): T;
  withoutBusyWait?<T>(body: () => T): T;
  namespaceRevision?(): number;
  /** Key-only aggregates over a well-formed Unicode prefix; empty sets return 0. */
  count(prefix: string): number;
  /** Maximum trailing decimal integer among matching keys ending in a digit. */
  maxNumber(prefix: string): number;
  putMany(
    entries: readonly BatchEntry[],
    options?: BatchOptions,
  ): readonly StateRecord[];
  listRange(options: RangeOptions): readonly StateRecord[];
  /** One bounded page of a key's events, newest first, found through an index on the key. */
  history(options: HistoryOptions): readonly StateEvent[];
}

export interface DeletableStateClient extends ExtendedStateClient {
  /**
   * Remove an existing record, guarded like a put, and return its deletion event. Its positive
   * revision advances once more; history remains, and recreation with expectRevision 0 continues
   * that sequence. A missing record is refused, never a successful repeated deletion.
   */
  delete(key: string, options: DeleteOptions): StateEvent;
}

/** forge.state@2: bounded Promise operations over the same namespace and owner as v1. */
export interface AsyncStateClient {
  get(key: string): Promise<StateRecord | undefined>;
  put(key: string, value: unknown, options: PutOptions): Promise<StateRecord>;
  putMany(
    entries: readonly BatchEntry[],
    options?: BatchOptions,
  ): Promise<readonly StateRecord[]>;
  range(options: RangeOptions): Promise<readonly StateRecord[]>;
  history(options: HistoryOptions): Promise<readonly StateEvent[]>;
  count(prefix: string): Promise<number>;
  max(prefix: string): Promise<number>;
}

export interface AsyncProjectStore {
  readonly identity: { readonly id: string; readonly name: string };
  readonly projectId: string;
  readonly state: AsyncStateClient;
}
export type AsyncPeerLookup =
  | {
      readonly status: "found";
      readonly identity: AsyncProjectStore["identity"];
      readonly state: AsyncStateClient;
    }
  | { readonly status: "not_found"; readonly ref: string }
  | {
      readonly status: "unavailable";
      readonly identity: AsyncProjectStore["identity"];
    }
  | {
      readonly status: "ambiguous";
      readonly ref: string;
      readonly candidates: readonly AsyncProjectStore["identity"][];
    };

export interface ProjectStoreOptions {
  readonly existing?: boolean;
}

/** forge.project-state@2: lazy project selection and registered, read-only peers. */
export interface AsyncStoreLevels {
  readonly caller: Caller;
  readonly inProject: boolean;
  readonly projectKey?: string | undefined;
  readonly defaultScope?: string | undefined;
  readonly warnings?: readonly Warning[];
  project(
    options?: ProjectStoreOptions,
  ): Promise<AsyncProjectStore | undefined>;
  peer(ref: string): Promise<AsyncPeerLookup>;
}
