import type {
  AcquireOptions,
  NumberedBuild,
  StateOwner,
  WriteOptions,
} from "../core/state/index.ts";
import type {
  BoundContext,
  LeaseHolder,
  LeaseRecord,
  StateEvent,
  StateRecord,
} from "../generated/types.ts";
import type {
  BatchEntry,
  BatchOptions,
  DeleteOptions,
  DeletableStateClient,
  ExtendedStateClient,
  HistoryOptions,
  PutOptions,
  RangeOptions,
  StateClient,
} from "../ports/state.ts";
import { refuse } from "../core/trust/index.ts";
import { jsonEqual } from "../contract/schema.ts";
import { formatComment } from "../blocks/work/comment.ts";

type ClientPutOptions = PutOptions &
  Pick<WriteOptions, "readSet" | "guard"> & { readonly subject?: string };
type ClientBatchOptions = BatchOptions & {
  readonly subject?: string;
  readonly receiptKey?: string;
  readonly guard?: () => void;
};
type Removal = { readonly key: string; readonly expectRevision: number };
type ClientDeleteOptions = DeleteOptions & {
  readonly subject?: string;
  readonly guard?: () => boolean;
};
type LandingCommentInput = {
  readonly id: string;
  readonly pr: number;
  readonly receipt: string;
  readonly generation: number;
};

/** Assembly capability extension; the outside-block forge.state@1 contract is unchanged.
 * Held puts fence the supplied subject (the record key by default) in the owner's transaction.
 */
export interface LeaseStateClient extends DeletableStateClient {
  delete(
    key: string,
    options: ClientDeleteOptions,
  ): ReturnType<DeletableStateClient["delete"]>;
  holder(): LeaseHolder;
  heldGeneration(subject: string): number;
  now(): number;
  formatComment(base: string, entries: readonly string[]): string;
  lease(subject: string): LeaseRecord | undefined;
  leases?(prefix?: string): readonly LeaseRecord[] | undefined;
  listPrefixes?(
    prefixes: readonly string[],
  ): ReadonlyMap<string, readonly StateRecord[]>;
  latestNumbered?(
    prefixes: readonly string[],
  ): ReadonlyMap<string, StateRecord>;
  latestHistory?(keys: readonly string[]): ReadonlyMap<string, StateEvent>;
  acquire(
    subject: string,
    durationMs: number,
    options?: AcquireOptions,
  ): LeaseRecord;
  renew(
    subject: string,
    durationMs: number,
    options?: BatchOptions,
  ): LeaseRecord;
  release(subject: string, options?: BatchOptions): LeaseRecord;
  releaseOwn(subject: string, options?: BatchOptions): LeaseRecord;
  withOwnLease(subject: string): LeaseStateClient;
  /** Write the next unused number under a key prefix; the owner keeps the floor, never the caller. */
  putNext(
    prefix: string,
    build: (key: string, number: number) => NumberedBuild,
    options?: { readonly subject?: string },
  ): StateRecord;
  /** Completes only the note already authorized by a fenced work landing. */
  appendLandingComment(
    input: LandingCommentInput,
    options?: BatchOptions,
  ): StateRecord;
  put(
    key: string,
    value: unknown,
    options: ClientPutOptions,
  ): ReturnType<StateClient["put"]>;
  /** Under a held lease a batch names the subject it is fenced to; there is no default. */
  putMany(
    entries: readonly BatchEntry[],
    options?: ClientBatchOptions,
  ): ReturnType<ExtendedStateClient["putMany"]>;
}

export interface RetryStateClient extends ExtendedStateClient {
  readonly keyed: boolean;
  prior?(prefix: string): StateRecord | undefined;
  putMany(
    entries: readonly BatchEntry[],
    options?: BatchOptions & { readonly receiptKey?: string },
  ): ReturnType<ExtendedStateClient["putMany"]>;
}

export interface RemovingStateClient {
  putManyRemoving(
    entries: readonly BatchEntry[],
    removals: readonly Removal[],
    options?: ClientBatchOptions,
  ): ReturnType<ExtendedStateClient["putMany"]>;
}

export function createStateClient(options: {
  readonly owner: StateOwner | undefined;
  readonly namespace: string;
  readonly context: BoundContext;
  readonly write: boolean;
  readonly requestId: string;
  readonly retryInput?: unknown;
  readonly allocated?: (key: string) => undefined;
  readonly onCommitted?: () => void;
  readonly writeGuard?: (() => void) | undefined;
}): LeaseStateClient & RemovingStateClient & RetryStateClient {
  const {
    owner,
    namespace,
    context,
    write,
    requestId,
    onCommitted,
    writeGuard,
  } = options;
  const combineGuard = (local?: () => void): (() => void) | undefined =>
    writeGuard === undefined
      ? local
      : local === undefined
        ? writeGuard
        : () => {
            writeGuard();
            local();
          };
  const request =
    "retryInput" in options
      ? { id: requestId, input: options.retryInput }
      : undefined;
  const acquired = new Map<string, LeaseRecord>();
  function writable(): StateOwner {
    if (!write)
      refuse(
        "GRANT_REQUIRED",
        "Operation did not declare its record write effect",
      );
    if (context.variant === "stateless")
      refuse(
        "CONTEXT_MISSING",
        "State writes require an actor and project or device context",
      );
    if (!owner) refuse("PROVIDER_MISSING", "Writable state is not open");
    return owner;
  }
  function committed<Args extends unknown[], Value>(
    state: StateOwner,
    mutator: (...args: Args) => Value,
    ...args: Args
  ): Value {
    if (!onCommitted) return mutator(...args);
    const { value, changed } = state.captureMutation(() => mutator(...args));
    if (changed) {
      try {
        const notified: unknown = onCommitted();
        if (notified !== undefined)
          void Promise.resolve(notified).catch(() => undefined);
      } catch {
        return value;
      }
    }
    return value;
  }
  function fence(subject: string) {
    if (context.variant !== "leased" || context.leaseMode !== "held")
      refuse("CONTEXT_MISSING", "This write requires a held lease context");
    return {
      subject,
      holder: { actor: context.actor, session: context.session },
      generation: context.leaseGeneration,
    };
  }
  function batchWrite(
    entries: readonly BatchEntry[],
    removals: readonly Removal[],
    batch?: ClientBatchOptions,
  ) {
    const state = writable();
    if (context.variant === "stateless")
      refuse("CONTEXT_MISSING", "Missing actor");
    if (context.variant === "leased" && context.leaseMode !== "held")
      refuse("CONTEXT_MISSING", "Acquisition cannot mutate records");
    if (context.variant === "leased" && batch?.subject === undefined)
      refuse(
        "CONTEXT_MISSING",
        "A batch write under a lease names the subject it is fenced to",
      );
    return committed(
      state,
      state.putMany.bind(state),
      namespace,
      entries.map((entry) => ({
        ...entry,
        value: structuredClone(entry.value),
      })),
      context.actor,
      {
        ...(batch?.readSet === undefined
          ? {}
          : { readSet: structuredClone(batch.readSet) }),
        ...(() => {
          const guard = combineGuard(batch?.guard);
          return guard === undefined ? {} : { guard };
        })(),
        ...(removals.length === 0
          ? {}
          : { removals: removals.map((removal) => ({ ...removal })) }),
        ...(context.variant === "leased" && batch?.subject !== undefined
          ? { fence: fence(batch.subject) }
          : {}),
        ...(request &&
          batch?.receiptKey !== undefined && {
            receipt: { ...request, key: batch.receiptKey },
          }),
      },
    );
  }
  return Object.freeze({
    keyed: request !== undefined,
    prior: (prefix: string) =>
      request && owner && context.variant !== "stateless"
        ? owner.priorNumbered(namespace, prefix, context.actor, request)
        : undefined,
    heldGeneration: (subject: string) => fence(subject).generation,
    holder() {
      if (context.variant !== "leased")
        refuse("CONTEXT_MISSING", "Missing lease holder");
      return structuredClone({
        actor: context.actor,
        session: context.session,
      });
    },
    now: () => Date.now(),
    formatComment,
    get: (key: string) => owner?.get(namespace, key),
    list: (prefix?: string) => owner?.list(namespace, prefix) ?? [],
    count: (prefix: string) => owner?.count(namespace, prefix) ?? 0,
    maxNumber: (prefix: string) => owner?.maxNumber(namespace, prefix) ?? 0,
    listRange: (range: RangeOptions) =>
      owner?.listRange(namespace, range) ?? [],
    history: (options: HistoryOptions) =>
      owner?.history(namespace, options) ?? [],
    events: (key?: string) => owner?.events(namespace, key) ?? [],
    lease: (subject: string) => owner?.lease(namespace, subject),
    leases: (prefix?: string) => owner?.leases(namespace, prefix) ?? [],
    listPrefixes: (prefixes: readonly string[]) =>
      owner?.listPrefixes(namespace, prefixes) ?? new Map(),
    latestNumbered: (prefixes: readonly string[]) =>
      owner?.latestNumbered(namespace, prefixes) ?? new Map(),
    latestHistory: (keys: readonly string[]) =>
      owner?.latestHistory(namespace, keys) ?? new Map(),
    appendLandingComment(input: LandingCommentInput, options?: BatchOptions) {
      const state = writable();
      const held = fence(`issue:${input.id}`);
      const authorityKey = `landing:${input.id}:${input.pr}`;
      const authority = state.get(namespace, authorityKey);
      const landing = authority?.value as
        | {
            id?: string;
            pr?: number;
            receipt?: string;
            generation?: number;
            note?: string;
          }
        | undefined;
      const issue = state.get(namespace, held.subject);
      const value = issue?.value as
        { status?: string; receipt?: string } | undefined;
      const lease = state.lease(namespace, held.subject);
      if (
        !authority ||
        !issue ||
        !landing ||
        landing.id !== input.id ||
        landing.pr !== input.pr ||
        landing.receipt !== input.receipt ||
        landing.generation !== input.generation ||
        held.generation !== input.generation ||
        lease?.generation !== input.generation ||
        value?.status !== "closed" ||
        value.receipt !== input.receipt ||
        typeof landing.note !== "string" ||
        !landing.note
      )
        refuse(
          "LEASE_REQUIRED",
          "No matching accepted landing authorizes this comment",
        );
      const prefix = `comment:${input.id}:`;
      const comments = state.list(namespace, prefix);
      const matching = comments.find((row) => {
        const body = (row.value as { body?: string }).body;
        return (
          body === landing.note || body?.startsWith(landing.note + "\nChecks: ")
        );
      });
      if (matching) return matching;
      // Only this accepted note may cross the expired lease boundary, never an issue write.
      const written = committed(
        state,
        state.putNext.bind(state),
        namespace,
        prefix,
        () => ({
          value: { id: input.id, body: landing.note },
          readSet: [
            ...(options?.readSet ?? []),
            { key: authorityKey, expectRevision: authority.revision },
            { key: held.subject, expectRevision: issue.revision },
          ],
        }),
        held.holder.actor,
      );
      if (!jsonEqual(state.get(namespace, written.key), written))
        refuse(
          "INTERNAL",
          "Accepted landing comment did not match its readback",
        );
      return written;
    },
    delete(key: string, options: ClientDeleteOptions) {
      const state = writable();
      if (context.variant === "stateless")
        refuse("CONTEXT_MISSING", "Missing actor");
      if (context.variant === "leased" && context.leaseMode !== "held")
        refuse("CONTEXT_MISSING", "Acquisition cannot mutate records");
      return committed(
        state,
        state.delete.bind(state),
        namespace,
        key,
        context.actor,
        {
          expectRevision: options.expectRevision,
          ...(options.guard === undefined ? {} : { guard: options.guard }),
          ...(options.readSet === undefined
            ? {}
            : { readSet: structuredClone(options.readSet) }),
          ...(context.variant === "leased"
            ? { fence: fence(options.subject ?? key) }
            : {}),
        },
      );
    },
    put(key: string, value: unknown, put: ClientPutOptions) {
      const state = writable();
      if (context.variant === "stateless")
        refuse("CONTEXT_MISSING", "Missing actor");
      if (context.variant === "leased" && context.leaseMode !== "held")
        refuse("CONTEXT_MISSING", "Acquisition cannot mutate records");
      return committed(
        state,
        state.put.bind(state),
        namespace,
        key,
        structuredClone(value),
        context.actor,
        {
          expectRevision: put.expectRevision,
          ...(put.readSet === undefined
            ? {}
            : { readSet: structuredClone(put.readSet) }),
          ...(() => {
            const guard = combineGuard(put.guard);
            return guard === undefined ? {} : { guard };
          })(),
          ...(context.variant === "leased"
            ? { fence: fence(put.subject ?? key) }
            : {}),
        },
      );
    },
    putNext(
      prefix: string,
      build: (key: string, number: number) => NumberedBuild,
      next?: { readonly subject?: string },
    ) {
      const state = writable();
      if (context.variant === "stateless")
        refuse("CONTEXT_MISSING", "Missing actor");
      if (context.variant === "leased" && context.leaseMode !== "held")
        refuse("CONTEXT_MISSING", "Acquisition cannot mutate records");
      if (context.variant === "leased" && next?.subject === undefined)
        refuse(
          "CONTEXT_MISSING",
          "A numbered write under a lease names its subject",
        );
      // The builder may run in an isolate; clone what it returns, as put does for its value.
      const cloned = (key: string, number: number) =>
        structuredClone(build(key, number));
      return committed(
        state,
        state.putNext.bind(state),
        namespace,
        prefix,
        cloned,
        context.actor,
        {
          ...(options.allocated && { allocated: options.allocated }),
          ...(request && { request }),
          ...(context.variant === "leased" && next?.subject !== undefined
            ? { fence: fence(next.subject) }
            : {}),
        },
      );
    },
    putMany(entries: readonly BatchEntry[], batch?: ClientBatchOptions) {
      return batchWrite(entries, [], batch);
    },
    putManyRemoving(
      entries: readonly BatchEntry[],
      removals: readonly Removal[],
      batch?: ClientBatchOptions,
    ) {
      return batchWrite(entries, removals, batch);
    },
    acquire(subject: string, durationMs: number, options?: AcquireOptions) {
      const state = writable();
      if (context.variant !== "leased" || context.leaseMode !== "acquire")
        refuse(
          "CONTEXT_MISSING",
          "Acquisition requires an acquire lease context",
        );
      const lease = committed(
        state,
        state.acquire.bind(state),
        namespace,
        subject,
        { actor: context.actor, session: context.session },
        durationMs,
        requestId,
        options,
      );
      acquired.set(subject, structuredClone(lease));
      return lease;
    },
    renew(subject: string, durationMs: number, options?: BatchOptions) {
      const state = writable();
      return committed(
        state,
        state.renew.bind(state),
        namespace,
        fence(subject),
        durationMs,
        options,
      );
    },
    withOwnLease(subject: string): LeaseStateClient {
      if (context.variant !== "leased")
        refuse("CONTEXT_MISSING", "Missing lease holder");
      const lease = writable().lease(namespace, subject);
      if (!lease) refuse("LEASE_NOT_HELD", "No lease on this subject");
      return Object.freeze({
        ...createStateClient({
          ...options,
          context: {
            ...context,
            leaseMode: "held",
            leaseGeneration: lease.generation,
          },
        }),
        now: this.now,
      });
    },
    releaseOwn(subject: string, options?: BatchOptions) {
      const state = writable();
      const lease = state.lease(namespace, subject);
      if (!lease) refuse("LEASE_NOT_HELD", "No lease on this subject");
      return committed(
        state,
        state.release.bind(state),
        namespace,
        { subject, holder: this.holder(), generation: lease.generation },
        options,
      );
    },
    release(subject: string, options?: BatchOptions) {
      const state = writable();
      const rollback =
        context.variant === "leased" && context.leaseMode === "acquire"
          ? acquired.get(subject)
          : undefined;
      // Acquisition may revoke only a grant returned to this invocation, never an ambient lease.
      const held = rollback
        ? { subject, holder: rollback.holder, generation: rollback.generation }
        : fence(subject);
      return committed(
        state,
        state.release.bind(state),
        namespace,
        held,
        options,
      );
    },
  });
}
