const { checkLaneModules } =
  require("./lane-modules.ts") as typeof import("./lane-modules.ts");
import type {
  HandlerCall,
  Operations,
  TrackerOperations,
} from "../../contract/author.ts";
import type { LeaseStateClient } from "../../assembly/state-client.ts";
import type { BatchEntry } from "../../ports/state.ts";
import type { DefaultLaneSnapshot } from "./lane-admission.ts";
const {
  isCommit,
  validReceipt,
  validReason,
  escapeDisplayText,
  quoteDisplayText,
  evidenceProblem,
  ASK,
  journalKey,
  clockKey,
  MERGE_KEY,
  approvalFor,
  MERGE_FILE_OUTPUT_LIMIT,
  learnMergeFiles,
  readMergeFiles,
  hostedCheck: { hostedGate, repo: hostedRepo },
} = require("./record-primitives.ts") as typeof import("./record-primitives.ts");
const {
  FILE_DECLARATION_REFUSALS,
  jsonBytes,
  normalizeFileDeclarations,
  overFileDeclarationBudget,
} =
  require("./file-declarations.ts") as typeof import("./file-declarations.ts");
const { GH_ENV } =
  require("../../contract/github-env.ts") as typeof import("../../contract/github-env.ts");
import type {
  ReceiptsService,
  ProcessService,
  EnvironmentService,
  FilesService,
  CryptoService,
} from "../../assembly/providers.ts";
import type {
  StateRecord,
  TrackerItem,
  UpdateItemInput,
  ListItemsInput,
  ItemRef,
  LeaseGrant,
  LeaseHolder,
  StateEvent,
} from "../../generated/types.ts";

declare const fail: (
  code: string,
  message: string,
  details?: { observed?: unknown; repair?: string },
) => never;
/** `prefix` is the id prefix the item was minted with; it is kept, never shown. */
type Stored = Omit<TrackerItem, "lease" | "revision" | "updatedAt"> & {
  readonly prefix?: string;
};
type DepInput = {
  readonly id: string;
  readonly target: string;
  readonly action: "add" | "remove";
  readonly expectRevision: number;
};
type LinkInput = {
  readonly id: string;
  readonly relation: string;
  readonly url: string;
};
type WorkListInput = ListItemsInput & {
  readonly labels?: readonly string[];
  readonly createdSince?: string;
};
type WorkConfig = {
  readonly lanes?: {
    readonly max?: number;
    readonly base?: string;
    readonly discardIgnored?: readonly string[];
    readonly autopilot?: {
      readonly enabled?: boolean;
      readonly budgets?: {
        readonly calls?: number;
        readonly reviewRounds?: number;
        readonly ciFixRounds?: number;
        readonly activeHours?: number;
      };
      readonly load?: {
        readonly minFreeMemoryMb?: number;
        readonly maxCpuPercent?: number;
      };
      readonly receiptChecks?: readonly string[];
      readonly rebuild?: { readonly argv: readonly string[] };
      readonly merge?: MergeSettings;
    };
  };
  readonly labelOrder?: readonly string[];
  readonly idPrefix?: string;
  readonly claimTtlSeconds?: number;
  readonly labels?: {
    readonly required?: readonly (
      | { readonly prefix: string; readonly oneOf?: never }
      | { readonly oneOf: readonly string[]; readonly prefix?: never }
    )[];
  };
};
type Checkpoint = {
  readonly step:
    "claimed" | "red" | "green" | "pushed" | "review" | "stopped" | "merged";
  readonly branch: string;
  readonly worktree: string;
  readonly head?: string;
  readonly pr?: string;
  readonly receipt?: string;
  readonly next: string;
};
type RecoveryPoint = Checkpoint & {
  readonly time: string;
  readonly commentId: string;
};
type ResumeRow = ItemRef & {
  readonly title: string;
  readonly step: Checkpoint["step"];
  readonly time: string;
  readonly claim?: {
    readonly status: "live" | "stale";
    readonly holder: LeaseHolder["session"];
    readonly expiresAt: string;
  };
};
type BoardInput = { id?: string; limit?: number; cursor?: string };
type BoardReason = {
  code: "CLOSED" | "HELD" | "BLOCKED_BY";
  id?: string;
  holder?: LeaseHolder;
  holderUnverified?: boolean;
  expiresAt?: string;
};
type CallBudget = ItemRef & {
  readonly used: number;
  readonly left: number;
  readonly stopBy: string;
};
type Lane = {
  issue: string;
  issueId?: string;
  attempt?: string;
  worktree: string;
  branch: string;
  brief: string;
  base?: string;
};
type LaneInput = ItemRef & { branch: string; brief: string; attempt?: string };
type LaneOutput = Lane & { lease?: TrackerItem["lease"] };
type LaneShow = LaneOutput & { evidence?: StateRecord };
type LearnFiles = (
  record: StateRecord,
) => Promise<import("./merge-files.ts").LearnedFiles | undefined>;
type CloseIssue = (
  call: HandlerCall<TrackerOperations<"issue">["issue.close"][0]>,
  validateOnly?: boolean | "receipt",
  deliveredUrl?: string,
  hostedProof?: string,
  learnFiles?: LearnFiles,
) => Promise<TrackerItem>;
type LaneRef = ItemRef & { attempt?: string };
type WorktreeRelease = {
  worktree: string;
  pr: number;
  discardIgnored?: boolean;
};
type CloseLaneInput = LaneRef & {
  setAside?: boolean;
  pr?: number;
  noPr?: boolean;
  receipt?: string;
  hostedEvidence?: true;
  dropped?: string;
  keepOpen?: boolean;
  discardIgnored?: boolean;
};
type TailInput = ItemRef & { pr?: number; head?: string };
type NextInput = {
  readonly id?: string;
  readonly all?: boolean;
  readonly pr?: number;
  readonly head?: string;
};
type FreezeState = { readonly frozen: boolean; readonly at?: string };
type StopInput = { readonly id?: string; readonly all?: boolean };
type ResumeInput = StopInput & {
  readonly approval?: { readonly quote?: string };
};
type Usage = { used: number; limit: number };
type LaneRow = {
  id: string;
  attempt?: string;
  step: string;
  pr?: number;
  stopped: boolean;
  calls: Usage;
  activeHours: Usage;
  rounds: { review: Usage; ci: Usage };
};
type Load = { freeMemoryMb: number; cpuBusyPercent: number };
type PendingClose = {
  issue: string;
  attempt?: string;
  pr?: number;
  worktree: string;
  resume: string[];
  resumeNote?: string;
};
const CLOSE_JOURNAL_VALUE_NOTE =
  "The receipt or dropped value must match the value saved in the lane's close journal.";
type LaneStatus = {
  enabled: boolean;
  stopped: boolean;
  stoppedLanes: string[];
  hold?: string;
  load?: Load;
  pendingCloses: PendingClose[];
  lanes: LaneRow[];
};
type MergeGateInput = {
  head: string;
  verdict: "MERGE" | "FIX";
  reviewer: string;
};
type ReplySource = { harness: string; thread: string; message?: string };
type TailRecordInput = {
  id?: string;
  action?: number;
  result?: string;
  mergeGate?: MergeGateInput;
  reply?: string;
  source?: ReplySource;
  request?: string;
  replaces?: string;
  scope?: Record<string, unknown>;
  ownerChannel?: Channel;
  approval?: unknown;
};
type ReplyResult = {
  recorded: true;
  mapped: boolean;
  answers: { lane: string; label: string; choice: string; hold: boolean }[];
  approvals: {
    lane: string;
    op: string;
    input: Record<string, unknown>;
    approval: { request: string; quote: string; source: ReplySource };
  }[];
};
type TailAction = {
  lane: string;
  step: string;
  n: number;
  kind:
    | "forge"
    | "run"
    | "harness"
    | "wait"
    | "pause"
    | "done"
    | "ask-owner"
    | "hand-to-owner";
  why: string;
  expect: string;
  budget: { actions: number; records: number };
  argv?: string[];
  ask?: string;
  raw?: string;
  approval?: { request: string; quote: string; source: ReplySource };
};
type WorkOperations = TrackerOperations<"issue"> & {
  readonly "lane.evidence": readonly [LaneEvidenceInput, StateRecord];
  readonly "lane.control": readonly [{ id?: string }, never];
  readonly "lane.dispatch": readonly [unknown, never];
  readonly "attempt.slots": readonly [ItemRef & { count: number }, unknown];
  readonly "attempt.reserve": readonly [
    ItemRef & { label?: string; ttlSeconds?: number },
    unknown,
  ];
  readonly "attempt.release": readonly [ItemRef & { attempt: string }, unknown];
  readonly "attempt.note": readonly [
    ItemRef & { attempt: string; body: string },
    unknown,
  ];
  readonly "attempt.evidence": readonly [
    ItemRef & {
      attempt: string;
      sha: string;
      receipt?: string;
      review?: string;
      metrics?: Record<string, number | string>;
    },
    ItemRef,
  ];
  readonly "attempt.select": readonly [
    ItemRef & {
      attempt?: string;
      combine?: string;
      none?: boolean;
      reason: string;
    },
    ItemRef,
  ];
  readonly "issue.invite": readonly [
    ItemRef & { session: string; device?: string },
    unknown,
  ];
  readonly "issue.join": readonly [ItemRef & { ttlSeconds?: number }, unknown];
  readonly "issue.leave": readonly [ItemRef, unknown];
  readonly "issue.claim": readonly [
    TrackerOperations<"issue">["issue.claim"][0] & {
      readonly reason?: string;
      readonly reopen?: string;
    },
    LeaseGrant,
  ];
  readonly "issue.board": readonly [BoardInput, unknown];
  readonly "lane.next": readonly [
    NextInput,
    TailAction | { actions: TailAction[] },
  ];
  readonly "lane.freeze": readonly [Record<string, never>, FreezeState];
  readonly "lane.unfreeze": readonly [Record<string, never>, FreezeState];
  readonly "lane.stop": readonly [StopInput, { stopped: string; at: string }];
  readonly "lane.resume": readonly [ResumeInput, { resumed: string }];
  readonly "lane.status": readonly [Record<string, never>, LaneStatus];
  readonly "lane.record": readonly [
    TailRecordInput,
    { lane: string; step: string; n: number; recorded: true } | ReplyResult,
  ];
  readonly "lane.attempt": readonly [
    LaneInput & { attempt: string },
    LaneOutput,
  ];
  readonly "lane.start": readonly [LaneInput, LaneOutput];
  readonly "lane.show": readonly [LaneRef, LaneShow];
  readonly "lane.release": readonly [
    LaneRef | WorktreeRelease,
    { issue?: string; removed: boolean; keptBranch?: string },
  ];
  readonly "lane.close": readonly [
    CloseLaneInput,
    {
      issue: string;
      status: string;
      removed: boolean;
      discarded: string[];
      leftover?: {
        path: string;
        reason: string;
        empty: boolean;
        next: string[][];
      };
    },
  ];
  readonly "issue.checkpoint": readonly [
    ItemRef & Checkpoint,
    ItemRef & { readonly commentId: string },
  ];
  readonly "issue.resume": readonly [
    { readonly id?: string },
    (
      | { readonly items: readonly ResumeRow[] }
      | (ItemRef & {
          readonly title: string;
          readonly body?: string;
          readonly checkpoint?: RecoveryPoint;
          readonly claim?: ReturnType<LeaseStateClient["lease"]>;
          readonly delivers: readonly StateRecord[];
          readonly calls: CallBudget;
          readonly comments: readonly StateRecord[];
          readonly more: boolean;
        })
    ),
  ];
  readonly "issue.call": readonly [
    ItemRef & { readonly role: string; readonly route?: string },
    ItemRef & {
      readonly commentId: string;
      readonly call: number;
      readonly left: number;
      readonly timeboxMinutes: number;
      readonly stopBy: string;
    },
  ];
  readonly "issue.ready": readonly [
    WorkListInput,
    { items: readonly TrackerItem[] },
  ];
  readonly "issue.blocked": readonly [
    WorkListInput,
    { items: readonly TrackerItem[] },
  ];
  readonly "issue.stale": readonly [
    WorkListInput,
    { items: readonly TrackerItem[] },
  ];
  readonly "issue.comments": readonly [
    ItemRef & { readonly limit?: number; readonly cursor?: string },
    {
      readonly records: readonly StateRecord[];
      readonly truncated?: true;
      readonly cursor?: string;
    },
  ];
  readonly "issue.events": readonly [
    ItemRef,
    { events: readonly StateEvent[] },
  ];
  readonly "issue.orient": readonly [
    ItemRef,
    { readonly id: string; readonly pack: string },
  ];
  readonly "issue.why": readonly [{ readonly target: string }, unknown];
  readonly "issue.preflight": readonly [{ readonly project?: string }, unknown];
  readonly "issue.dep": readonly [DepInput, TrackerItem];
  readonly "issue.link": readonly [LinkInput, StateRecord];
  readonly "issue.links": readonly [
    { readonly id: string } | { readonly url: string },
    { records: readonly StateRecord[] },
  ];
  readonly "issue.tree": readonly [
    { readonly id?: string; readonly limit?: number },
    {
      items: readonly TreeNode[];
      parentless: { count: number; ids: readonly string[] };
      closedParents: { count: number; ids: readonly string[] };
      truncated: boolean;
    },
  ];
  readonly "issue.lint": readonly [
    ListItemsInput,
    { problems: readonly string[] },
  ];
};
type Attempt = {
  id: string;
  label?: string;
  holder: LeaseHolder;
  baseRevision: number;
  createdAt: string;
};
const attempts = (state: LeaseStateClient, id: string) =>
  state
    .list(`attempt:${id}:`)
    .toSorted(
      (a, b) =>
        Number((a.value as Attempt).id.slice(8)) -
        Number((b.value as Attempt).id.slice(8)),
    );
function attemptView(state: LeaseStateClient, record: StateRecord) {
  const lease = state.lease(key(record.key));
  return {
    ...(record.value as Attempt),
    live: !!live(state, record.key),
    ...(lease
      ? { generation: lease.generation, expiresAt: lease.expiresAt }
      : {}),
    evidence: state.count(`evidence:${record.key}:`),
  };
}
type TreeNode = {
  readonly item: TrackerItem;
  readonly openChildren: number;
  readonly closedChildren: number;
  readonly children: readonly TreeNode[];
};
const kinds: readonly string[] = ["task", "bug", "feature", "epic"];
/**
 * Items are stored as `work-<n>`, the form they have always had, and shown as `<idPrefix>-<n>`.
 * The number is the identity, so changing the prefix rewrites nothing. An id resolves only with
 * the current prefix or one this project has minted ids with, so another project's id is refused
 * instead of naming an unrelated item here. Malformed ids are refused before lookup.
 */
const STORED = "work-";
const QUALIFIED = /^([a-z0-9]+(?:-[a-z0-9]+)*)-(\d+)$/i;
const displayIssueId = (id: string): string =>
  QUALIFIED.exec(id)?.[0] === id ? id : quoteDisplayText(id);
const recordJson = (input: object): string =>
  escapeDisplayText(JSON.stringify(input)).replaceAll("'", "\\u0027");
type Ids = {
  readonly prefix: string;
  readonly stored: (id: string) => string;
  readonly shown: (id: string) => string;
};
/** The current prefix and every one an item was minted with; an item from before they were recorded was minted as `work`. */
function accepted(state: LeaseStateClient, prefix: string): readonly string[] {
  const used = state
    .list("issue:")
    .map((record) => stored(record).prefix ?? "work");
  return [...new Set([prefix, ...used])];
}
function idsFor(state: LeaseStateClient, config: unknown): Ids {
  const prefix = (config as WorkConfig | undefined)?.idPrefix ?? "work";
  let known: readonly string[] | undefined;
  return {
    prefix,
    stored(id) {
      const match = QUALIFIED.exec(id);
      if (!match)
        fail(
          "INPUT_INVALID",
          `Invalid issue id ${JSON.stringify(id)}; expected <prefix>-<n> (for example ${prefix}-1)`,
        );
      const given = match[1]!.toLowerCase();
      if (given !== prefix) {
        known ??= accepted(state, prefix);
        if (!known.includes(given))
          fail(
            "INPUT_INVALID",
            `Unknown id prefix ${given} in ${id}; this project's ids carry ${known.join(", ")}`,
          );
      }
      return `${STORED}${match[2]}`;
    },
    shown(id) {
      const number = id.slice(STORED.length);
      return id.startsWith(STORED) && /^\d+$/.test(number)
        ? `${prefix}-${number}`
        : id;
    },
  };
}
const key = (id: string): string => `issue:${id}`;
function client(services: unknown): LeaseStateClient {
  if (
    typeof services !== "object" ||
    services === null ||
    !("state" in services)
  )
    fail("SERVICE_MISSING", "The work block requires its bound state service");
  const state = services.state as LeaseStateClient;
  if (
    !state ||
    typeof state.lease !== "function" ||
    typeof state.acquire !== "function"
  )
    fail(
      "SERVICE_MISSING",
      "The work block requires the lease-capable state binding",
    );
  return state;
}
function withReadFence(
  services: unknown,
  given: string,
  config: unknown,
  prefixes: readonly string[],
) {
  const { state, id } = issueTarget(services, config, given);
  const reads = prefixReads(state, id, prefixes);
  return {
    ...(services as object),
    state: {
      ...state,
      put: (...[key, value, options]: Parameters<LeaseStateClient["put"]>) =>
        state.put(key, value, {
          ...options,
          readSet: [...(options.readSet ?? []), ...reads],
        }),
      acquire: (
        ...[subject, duration, options]: Parameters<LeaseStateClient["acquire"]>
      ) =>
        state.acquire(subject, duration, {
          ...options,
          readSet: [...(options?.readSet ?? []), ...reads],
        }),
    },
  };
}
function get(state: LeaseStateClient, id: string, given = id): StateRecord {
  const record = state.get(key(id));
  if (!record) fail("NOT_FOUND", `Issue ${given} was not found`);
  return record;
}
const revisionReads = (
  rows: readonly Pick<StateRecord, "key" | "revision">[],
) => rows.map((row) => ({ key: row.key, expectRevision: row.revision }));
function prefixReads(
  state: LeaseStateClient,
  id: string,
  prefixes: readonly string[],
) {
  return prefixes.map((prefix) => ({
    key: `${prefix}:${id}`,
    expectRevision: state.get(`${prefix}:${id}`)?.revision ?? 0,
  }));
}
function bind(services: unknown, config: unknown) {
  const state = client(services);
  return { state, ids: idsFor(state, config) };
}
function issueTarget(services: unknown, config: unknown, given: string) {
  const bound = bind(services, config);
  return { ...bound, id: bound.ids.stored(given) };
}
function existingIssue(services: unknown, config: unknown, given: string) {
  const found = issueTarget(services, config, given);
  get(found.state, found.id, given);
  return found;
}
function issueView(
  state: LeaseStateClient,
  ids: Ids,
  id: string,
  given = id,
): TrackerItem {
  return item(state, get(state, id, given), ids);
}
const stamp = (state: LeaseStateClient): string =>
  new Date(state.now()).toISOString();
const claimTtlMs = (seconds: number | undefined, config: unknown): number =>
  (seconds ?? (config as WorkConfig | undefined)?.claimTtlSeconds ?? 3600) *
  1000;
function assertHeld(state: LeaseStateClient, subject: string): void {
  state.putMany([], { subject: key(subject) });
}
function attemptRecord(
  state: LeaseStateClient,
  id: string,
  attempt: string,
): StateRecord {
  const record = state.get(`attempt:${id}:${attempt}`);
  if (!record) fail("LEASE_NOT_HELD", "No such attempt on this issue");
  return record;
}
function assertReleased(
  state: LeaseStateClient,
  subject: string,
  released: unknown,
  message: string,
): void {
  if (canonical(state.lease(key(subject))) !== canonical(released))
    fail("INTERNAL", message);
}
function passReceipt(
  services: unknown,
  id: string,
  unavailable: string,
  invalid: string,
  requireNewest = false,
) {
  const receipts = (services as { receipts?: ReceiptsService }).receipts;
  if (!receipts || typeof receipts.get !== "function")
    fail("RECEIPTS_UNAVAILABLE", unavailable);
  const receipt = receipts.get(id);
  if (receipt?.reason?.startsWith("TRACKED_INPUTS_DIRTY:"))
    fail("TRACKED_INPUTS_DIRTY", receipt.reason);
  if (!receipt || receipt.status !== "PASS") fail("RECEIPT_INVALID", invalid);
  if (requireNewest) refuseSupersededReceipt(services, id);
  return receipt;
}
function refuseSupersededReceipt(services: unknown, id: string): void {
  const receipts = (services as { receipts?: ReceiptsService }).receipts;
  if (!receipts || typeof receipts.supersededBy !== "function") return;
  const blocker = receipts.supersededBy(id);
  if (!blocker) return;
  fail(
    "RECEIPT_SUPERSEDED",
    `Receipt ${id} is superseded by newer receipt ${blocker.id} (${blocker.status}) for ${blocker.subject}`,
    {
      observed: {
        receipt: id,
        supersededBy: blocker.id,
        supersededStatus: blocker.status,
      },
      repair: "Run the checks again and close with the newest receipt id",
    },
  );
}
function stored(record: Pick<StateRecord, "value">): Stored {
  return record.value as Stored;
}
function closeReceiptNeedsNewest(
  receiptId: string | undefined,
  verifiedHosted: boolean | undefined,
  record: StateRecord,
): receiptId is string {
  if (receiptId === undefined || verifiedHosted) return false;
  const previous = stored(record);
  return !(previous.status === "closed" && previous.receipt === receiptId);
}
function unreleased(state: LeaseStateClient, id: string) {
  const lease = state.lease(key(id));
  return lease && lease.releasedAt === undefined ? lease : undefined;
}
function live(state: LeaseStateClient, id: string) {
  const lease = unreleased(state, id);
  return lease && Date.parse(lease.expiresAt) > state.now() ? lease : undefined;
}
function withLeaseSnapshot(
  state: LeaseStateClient,
  now = state.now(),
): LeaseStateClient {
  if (typeof state.leases !== "function") return { ...state, now: () => now };
  const rows = state.leases("issue:");
  if (rows === undefined) return { ...state, now: () => now };
  const bySubject = new Map<string, ReturnType<LeaseStateClient["lease"]>>();
  for (const entry of rows) bySubject.set(entry.subject, entry);
  return {
    ...state,
    now: () => now,
    lease: (subject) =>
      subject.startsWith("issue:")
        ? bySubject.get(subject)
        : state.lease(subject),
  };
}
const cleanupKey = (id: string) => `cleanup:${id}`;
function cleanupHeld(state: LeaseStateClient, id: string): string | undefined {
  const value = state.get(cleanupKey(id))?.value as
    { expiresAt: string } | undefined;
  return value && Date.parse(value.expiresAt) > state.now()
    ? value.expiresAt
    : undefined;
}
function reserveCleanup(
  state: LeaseStateClient,
  id: string,
  issue: StateRecord | undefined,
  deadline: number,
  cleanupBudget: number,
) {
  const previous = state.get(cleanupKey(id));
  const held = cleanupHeld(state, id);
  if (held) cleanupConflict(held);
  const expiresAt = new Date(deadline + cleanupBudget + 1000).toISOString();
  const reservation = persist(
    state,
    cleanupKey(id),
    { expiresAt },
    previous?.revision ?? 0,
    undefined,
    [{ key: key(id), expectRevision: issue?.revision ?? 0 }],
  );
  return { reservation, expiresAt };
}
function cleanupConflict(expiresAt: string): never {
  fail(
    "INPUT_CONFLICT",
    `Lane cleanup is in progress; the reservation expires at ${expiresAt}. Wait until then and retry; no repair is needed`,
  );
}
function item(
  state: LeaseStateClient,
  record: Pick<StateRecord, "value" | "revision" | "updatedAt">,
  ids: Ids,
): TrackerItem {
  const {
    closeReason: _reason,
    prefix: _prefix,
    ...value
  } = stored(record) as Stored & { closeReason?: string };
  const lease = live(state, value.id);
  return {
    ...value,
    id: ids.shown(value.id),
    dependsOn: value.dependsOn.map(ids.shown),
    ...(value.parent === undefined ? {} : { parent: ids.shown(value.parent) }),
    updatedAt: record.updatedAt,
    revision: record.revision,
    ...(lease ? { lease } : {}),
  };
}
const invitations = (state: LeaseStateClient, id: string) =>
  state.list(`participant:${id}:`);
const matches = (a: LeaseHolder, b: LeaseHolder) =>
  a.session.id === b.session.id &&
  (a.session.device !== undefined
    ? a.session.device === b.session.device
    : a.actor.kind === b.actor.kind && a.actor.id === b.actor.id);
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object" && value !== null)
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "undefined";
}
function copyPlanned<T>(value: T, seen = new Map<object, object>()): T {
  if (value === null || typeof value !== "object") return value;
  const old = seen.get(value);
  if (old) return old as T;
  if (
    !Array.isArray(value) &&
    Object.prototype.toString.call(value) !== "[object Object]"
  )
    return value;
  const copied: object = Array.isArray(value)
    ? new Array<unknown>(value.length)
    : (Object.create(Object.getPrototypeOf(value) as object | null) as object);
  seen.set(value, copied);
  for (const key of Object.keys(value))
    Object.defineProperty(copied, key, {
      value: copyPlanned(Reflect.get(value, key) as unknown, seen),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  return copied as T;
}
class RuntimeWriteRefusal extends Error {
  constructor(cause: unknown) {
    super("Runtime staging refused", { cause });
  }
}
function rejectRuntimeWrite(error: unknown): never {
  throw error instanceof RuntimeWriteRefusal ? error.cause : error;
}
function atomicRuntime<Input, Output>(
  handler: (call: HandlerCall<Input>) => Output,
  bindState: (state: LeaseStateClient) => LeaseStateClient = (state) => state,
): (call: HandlerCall<Input>) => Output {
  return (call) => {
    let planned: LeaseStateClient | undefined;
    let finish = () => {};
    const open = (): LeaseStateClient => {
      if (planned) return planned;
      const state = bindState(client(call.services));
      const entries = new Map<string, BatchEntry>();
      const records = new Map<string, StateRecord>();
      const reads = new Map<string, number>();
      let subject: string | undefined;
      let explicitBatch = false;
      let writeFailure: RuntimeWriteRefusal | undefined;
      const stage = <T,>(write: () => T): T => {
        if (writeFailure) throw writeFailure;
        try {
          return write();
        } catch (error) {
          writeFailure ??= new RuntimeWriteRefusal(error);
          throw writeFailure;
        }
      };
      const constraints = (
        options: Parameters<LeaseStateClient["putMany"]>[1],
      ) => {
        if (options?.subject !== undefined) {
          if (subject !== undefined && subject !== options.subject)
            return fail(
              "CONTEXT_MISSING",
              "A runtime batch has one lease subject",
            );
          subject = options.subject;
        }
        for (const read of options?.readSet ?? []) {
          const staged = entries.get(read.key);
          if (staged && records.get(read.key)?.revision !== read.expectRevision)
            return fail(
              "REVISION_CONFLICT",
              "Runtime staged read revision changed",
            );
          const revision = staged?.expectRevision ?? read.expectRevision;
          if (reads.has(read.key) && reads.get(read.key) !== revision)
            return fail(
              "REVISION_CONFLICT",
              "Runtime candidate read revisions differ",
            );
          reads.set(read.key, revision);
        }
      };
      const draft: LeaseStateClient = {
        ...state,
        get: (key) => copyPlanned(records.get(key) ?? state.get(key)),
        list: (prefix = "") => {
          const found = new Map(
            state.list(prefix).map((row) => [row.key, row]),
          );
          for (const [key, record] of records)
            if (key.startsWith(prefix)) found.set(key, record);
          return copyPlanned(
            [...found.values()].sort((a, b) =>
              a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
            ),
          );
        },
        put: (key, value, options) =>
          stage(() => {
            const prior = draft.get(key);
            if ((prior?.revision ?? 0) !== options.expectRevision)
              return fail(
                "REVISION_CONFLICT",
                "Runtime candidate revision changed",
              );
            constraints(options);
            entries.set(key, {
              key,
              value: copyPlanned(value),
              expectRevision:
                entries.get(key)?.expectRevision ?? options.expectRevision,
            });
            const record: StateRecord = {
              namespace: "forge/work",
              key,
              value: copyPlanned(value),
              revision: (prior?.revision ?? 0) + 1,
              updatedAt: stamp(state),
              updatedBy: prior?.updatedBy ?? { kind: "agent", id: "planned" },
            };
            records.set(key, record);
            return copyPlanned(record);
          }),
        putMany: (values, options) =>
          stage(() => {
            constraints(options);
            explicitBatch = true;
            return values.map((entry) =>
              draft.put(entry.key, entry.value, entry),
            );
          }),
      };
      finish = () => {
        if (writeFailure) throw writeFailure;
        if (!entries.size && !explicitBatch) return;
        const accepted = state.putMany([...entries.values()], {
          ...(subject === undefined ? {} : { subject }),
          readSet: [...reads].map(([key, expectRevision]) => ({
            key,
            expectRevision,
          })),
        });
        if (accepted.length !== entries.size)
          fail("INTERNAL", "Runtime batch readback omitted a record");
        for (const record of accepted) checked(state, record);
      };
      planned = draft;
      return draft;
    };
    const original =
      call.services !== null && typeof call.services === "object"
        ? call.services
        : null;
    const services = Object.create(
      original === null
        ? null
        : (Object.getPrototypeOf(original) as object | null),
      {
        ...Object.getOwnPropertyDescriptors(original ?? {}),
        state: { get: open, enumerable: true },
      },
    ) as object;
    try {
      const result = handler({ ...call, services });
      if (result instanceof Promise)
        return result
          .then((value: unknown) => {
            finish();
            return value;
          })
          .catch(rejectRuntimeWrite) as Output;
      finish();
      return result;
    } catch (error) {
      return rejectRuntimeWrite(error);
    }
  };
}
const MAX_OUTPUT_BYTES = 1_048_576;
const MAX_OUTPUT_NODES = 100_000;

function outputNodes(value: unknown): number {
  if (value === null || typeof value !== "object") return 1;
  let nodes = 1;
  for (const child of Array.isArray(value) ? value : Object.values(value))
    nodes += outputNodes(child);
  return nodes;
}

function boundedItem(
  state: LeaseStateClient,
  value: object,
  revision: number,
  ids: Ids,
  checkFiles = true,
): TrackerItem {
  if (checkFiles && overFileDeclarationBudget(value))
    fail("INPUT_INVALID", FILE_DECLARATION_REFUSALS.size);
  const projection = item(
    state,
    { value, revision, updatedAt: stamp(state) },
    ids,
  );
  if (jsonBytes(projection) > (MAX_OUTPUT_BYTES * 3) / 4)
    fail("LIMIT_EXCEEDED", `output exceeds maxOutputBytes ${MAX_OUTPUT_BYTES}`);
  return projection;
}
function persist(
  state: LeaseStateClient,
  recordKey: string,
  value: unknown,
  expectRevision: number,
  subject?: string,
  readSet?: readonly {
    readonly key: string;
    readonly expectRevision: number;
  }[],
): StateRecord {
  const written = state.put(recordKey, value, {
    expectRevision,
    ...(subject === undefined ? {} : { subject }),
    ...(readSet === undefined ? {} : { readSet }),
  });
  return checked(state, written);
}
function checked(state: LeaseStateClient, written: StateRecord): StateRecord {
  const read = state.get(written.key);
  if (canonical(read) !== canonical(written))
    fail(
      "INTERNAL",
      "Accepted write did not match its readback; reconcile before retrying",
    );
  return written;
}
function checkedNext(
  state: LeaseStateClient,
  written: StateRecord,
): StateRecord {
  const replayed = (state.get(written.key)?.revision ?? 0) > written.revision;
  return replayed ? written : checked(state, written);
}
/** Appends under a numbered prefix: the owner picks the number and advances its floor in the write's own transaction. */
function appendNext(
  state: LeaseStateClient,
  prefix: string,
  value: unknown,
  subject?: string,
): StateRecord {
  return checkedNext(
    state,
    state.putNext(
      prefix,
      () => ({ value }),
      subject === undefined ? undefined : { subject },
    ),
  );
}
function checkKind(kind: string | undefined): void {
  if (kind !== undefined && !kinds.includes(kind))
    fail(
      "INPUT_INVALID",
      `Unknown issue kind ${kind}; known kinds: ${kinds.join(", ")}`,
    );
}
function dependencyGraph(
  state: LeaseStateClient,
  initial: readonly StateRecord[] = [],
  edges = (value: Stored): readonly string[] => value.dependsOn,
) {
  const records = new Map<string, StateRecord | undefined>(
    initial.map((record) => [stored(record).id, record]),
  );
  const readSet: { key: string; expectRevision: number }[] = [];
  const missing = new Set<string>();
  const complete = new Map<string, boolean>();
  const read = (id: string): StateRecord | undefined => {
    if (!records.has(id)) {
      const record = state.get(key(id));
      records.set(id, record);
      if (record)
        readSet.push({ key: record.key, expectRevision: record.revision });
      else missing.add(id);
    }
    return records.get(id);
  };
  const check = (id: string, dependencies?: readonly string[]): boolean => {
    if (complete.has(id)) return complete.get(id)!;
    const root = dependencies ?? edges(stored(read(id)!));
    const active = new Set([id]);
    const stack = [{ id, dependencies: root, index: 0, valid: true }];
    while (stack.length) {
      const frame = stack[stack.length - 1]!;
      if (frame.index === frame.dependencies.length) {
        active.delete(frame.id);
        complete.set(frame.id, frame.valid);
        stack.pop();
        if (!stack.length) return frame.valid;
        stack[stack.length - 1]!.valid &&= frame.valid;
        continue;
      }
      const next = frame.dependencies[frame.index++]!;
      if (active.has(next)) {
        frame.valid = false;
        continue;
      }
      if (complete.has(next)) {
        frame.valid &&= complete.get(next)!;
        continue;
      }
      const record = read(next);
      if (!record) {
        complete.set(next, false);
        frame.valid = false;
        continue;
      }
      active.add(next);
      stack.push({
        id: next,
        dependencies: edges(stored(record)),
        index: 0,
        valid: true,
      });
    }
    return true;
  };
  return { read, check, readSet, missing };
}
function validateDependencies(
  state: LeaseStateClient,
  id: string,
  dependencies: readonly string[],
  ids: Ids,
  parent = false,
): readonly { readonly key: string; readonly expectRevision: number }[] {
  const graph = dependencyGraph(
    state,
    [],
    parent
      ? (value) => (value.parent === undefined ? [] : [value.parent])
      : undefined,
  );
  if (!graph.check(id, dependencies)) {
    const [missing] = graph.missing;
    if (missing !== undefined)
      fail("NOT_FOUND", `Issue ${ids.shown(missing)} was not found`);
    fail(
      "INPUT_CONFLICT",
      parent
        ? "Parents must not contain a cycle"
        : "Dependencies must not contain a cycle",
    );
  }
  return graph.readSet;
}
function blocked(
  graph: ReturnType<typeof dependencyGraph>,
  value: Stored,
): boolean {
  return blockedBy(graph, value).length > 0;
}
function blockedBy(
  graph: ReturnType<typeof dependencyGraph>,
  value: Stored,
): readonly string[] {
  return value.dependsOn.filter((id) => {
    const dependency = graph.read(id);
    return !dependency || stored(dependency).status !== "closed";
  });
}
function holder(state: LeaseStateClient, id: string) {
  const lease = unreleased(state, id);
  return lease ? { holder: lease.holder, holderUnverified: true } : {};
}
function readiness(
  state: LeaseStateClient,
  graph: ReturnType<typeof dependencyGraph>,
  value: Stored,
  ids: Ids,
): BoardReason[] {
  const lease = live(state, value.id);
  const reasons: BoardReason[] = [];
  if (value.status === "closed") reasons.push({ code: "CLOSED" });
  if (lease)
    reasons.push({
      code: "HELD",
      ...holder(state, value.id),
      expiresAt: lease.expiresAt,
    });
  return [
    ...reasons,
    ...blockedBy(graph, value).map((id) => ({
      code: "BLOCKED_BY" as const,
      id: ids.shown(id),
      ...holder(state, id),
    })),
  ];
}
const BOARD_PAGE_BYTES = 524288;
const BOARD_LIST_LIMIT = 20;
function board(services: unknown, input: BoardInput, config: unknown) {
  const state = client(services),
    crypto = (services as { crypto?: CryptoService }).crypto;
  if (!crypto) fail("UNAVAILABLE", "Board requires crypto service");
  const now = state.now(),
    ids = idsFor(state, config),
    records = state.list("issue:");
  const snapshot =
    !input.id && records.length > 0
      ? withLeaseSnapshot(state, now)
      : { ...state, now: () => now };
  const graph = dependencyGraph(state, records),
    reverse = new Map<string, { id: string }[]>();
  for (const record of records) {
    const value = stored(record);
    if (value.status !== "open") continue;
    for (const dependency of value.dependsOn) {
      const rows = reverse.get(dependency) ?? [];
      rows.push({ id: ids.shown(value.id) });
      reverse.set(dependency, rows);
    }
  }
  const latest = (prefix: string) =>
    state.get(`${prefix}${state.maxNumber(prefix)}`);
  const ordered = (
    input.id ? [get(state, ids.stored(input.id), input.id)] : records
  )
    .filter((record) => {
      const value = stored(record);
      return (
        input.id ||
        (value.status === "open" &&
          holder(snapshot, value.id).holder !== undefined)
      );
    })
    .map((record) => {
      const id = stored(record).id;
      const activity = Math.max(
        ...[record, latest(`comment:${id}:`), latest(`link:${id}:`)].map((r) =>
          r ? Date.parse(r.updatedAt) : 0,
        ),
        Date.parse(
          state.history({ key: key(id), limit: 1 })[0]?.at ??
            "1970-01-01T00:00:00Z",
        ),
      );
      return { record, id, activity };
    })
    .sort((a, b) => b.activity - a.activity || a.id.localeCompare(b.id));
  const fingerprint = crypto.sha256(
    JSON.stringify(ordered.map(({ id }) => id)),
  );
  let offset = 0;
  if (input.cursor !== undefined) {
    let cursor: unknown;
    try {
      cursor = JSON.parse(input.cursor);
    } catch {
      fail("INPUT_INVALID", "Invalid board cursor");
    }
    if (
      !Array.isArray(cursor) ||
      cursor.length !== 2 ||
      typeof cursor[0] !== "string" ||
      !Number.isSafeInteger(cursor[1]) ||
      cursor[1] < 0
    )
      fail("INPUT_INVALID", "Invalid board cursor");
    if (cursor[0] !== fingerprint)
      fail("CURSOR_STALE", "restart from the first page");
    offset = cursor[1] as number;
    if (offset > ordered.length) fail("INPUT_INVALID", "Invalid board cursor");
  }
  const page = ordered.slice(offset, offset + (input.limit ?? 100));
  const items = page.map(({ record, id }) => {
    const value = stored(record),
      lease = unreleased(snapshot, id);
    const checkpoint = recoveryOf(state, id);
    const pr = deliveryLinks(state, id).at(-1);
    const notReadyBecause = readiness(snapshot, graph, value, ids);
    return {
      id: ids.shown(id),
      title: value.title,
      ...holder(snapshot, id),
      ...(lease
        ? {
            leaseState: live(snapshot, id) ? "live" : "stale",
            expiresAt: lease.expiresAt,
          }
        : {}),
      ...(checkpoint ? { lastCheckpointAt: checkpoint.time } : {}),
      ...(pr ? { pr: pr.url } : checkpoint?.pr ? { pr: checkpoint.pr } : {}),
      blockers: notReadyBecause
        .filter((r) => r.code === "BLOCKED_BY")
        .map(({ code: _code, ...reason }) => reason),
      dependents: reverse.get(id) ?? [],
      ready: notReadyBecause.length === 0,
      notReadyBecause,
    };
  });
  if (!input.id) {
    for (const row of items) {
      if (row.blockers.length > BOARD_LIST_LIMIT) {
        Object.assign(row, {
          blockersTotal: row.blockers.length,
          blockedByTotal: row.blockers.length,
        });
        row.blockers.splice(BOARD_LIST_LIMIT);
        row.notReadyBecause = [
          ...row.notReadyBecause.filter((r) => r.code !== "BLOCKED_BY"),
          ...row.notReadyBecause
            .filter((r) => r.code === "BLOCKED_BY")
            .slice(0, BOARD_LIST_LIMIT),
        ];
      }
      if (row.dependents.length > BOARD_LIST_LIMIT) {
        Object.assign(row, { dependentsTotal: row.dependents.length });
        row.dependents = row.dependents.slice(0, BOARD_LIST_LIMIT);
      }
    }
  }
  let bytes = 0;
  for (let index = 0; index < items.length; index++) {
    const next = (index === 0 ? 0 : 1) + jsonBytes(items[index]);
    if (index > 0 && bytes + next > BOARD_PAGE_BYTES) {
      items.splice(index);
      page.splice(index);
      break;
    }
    bytes += next;
  }
  const truncated = ordered.length > offset + page.length;
  return {
    items,
    snapshotAt: new Date(now).toISOString(),
    truncated,
    ...(truncated
      ? { cursor: JSON.stringify([fingerprint, offset + page.length]) }
      : {}),
  };
}
/** Position of the first configured label an item carries; items with none rank last. */
function rank(order: readonly string[], value: Stored): number {
  const at = order.findIndex((label) => value.labels.includes(label));
  return at === -1 ? order.length : at;
}
function list(
  rawState: LeaseStateClient,
  input: WorkListInput,
  mode?: "ready" | "blocked" | "stale",
  config?: WorkConfig,
  crypto?: CryptoService,
) {
  let records = rawState.list("issue:");
  const state =
    records.length > 0
      ? withLeaseSnapshot(rawState)
      : { ...rawState, now: () => rawState.now() };
  const graph = dependencyGraph(state, records);
  const ids = idsFor(state, config);
  const parent =
    input.parent === undefined || input.parent === "none"
      ? undefined
      : ids.stored(input.parent);
  if (input.parent !== undefined)
    records = records.filter((record) => stored(record).parent === parent);
  if (input.kind !== undefined)
    records = records.filter((record) => stored(record).kind === input.kind);
  const wanted = [...(input.labels ?? []), ...(input.label ?? [])];
  if (wanted?.length)
    records = records.filter((record) =>
      wanted.every((label) => stored(record).labels.includes(label)),
    );
  if (input.status)
    records = records.filter(
      (record) => stored(record).status === input.status,
    );
  if (input.createdSince !== undefined) {
    const since = Date.parse(input.createdSince);
    records = records.filter(
      (record) => Date.parse(stored(record).createdAt) >= since,
    );
  }
  const wantReady =
    mode === "ready" || (mode === undefined && input.ready === true);
  const wantBlocked =
    mode === "blocked" || (mode === undefined && input.blocked === true);
  const wantStale =
    mode === "stale" || (mode === undefined && input.stale === true);
  if (wantReady || wantBlocked || wantStale)
    records = records.filter((record) => {
      const value = stored(record);
      if (value.status !== "open") return false;
      const isBlocked =
        wantBlocked || wantReady ? blocked(graph, value) : false;
      if (wantBlocked && !isBlocked) return false;
      if (wantStale) {
        const lease = unreleased(state, value.id);
        if (lease === undefined || Date.parse(lease.expiresAt) > state.now())
          return false;
      }
      return !(wantReady && (isBlocked || live(state, value.id)));
    });
  // Missing config means no order; a stable sort keeps the stored order within one rank.
  const order = mode === "ready" ? (config?.labelOrder ?? []) : [];
  if (order.length)
    records = records.toSorted(
      (a, b) => rank(order, stored(a)) - rank(order, stored(b)),
    );
  const { after, limit = 1000, ...filters } = input;
  let fingerprint: string | undefined;
  const cursor = (position: number) => {
    if (!crypto)
      fail("UNAVAILABLE", "Issue pagination requires crypto service");
    fingerprint ??= crypto.sha256(
      canonical([
        mode ?? "list",
        order,
        filters,
        records.map((record) => stored(record).id),
      ]),
    );
    return position + ":" + fingerprint;
  };
  let offset = 0;
  if (after !== undefined) {
    offset = Number(after.split(":")[0]);
    if (
      !Number.isSafeInteger(offset) ||
      offset < 1 ||
      offset >= records.length ||
      cursor(offset) !== after
    )
      fail(
        "INPUT_INVALID",
        "Invalid or stale after cursor. Restart with the same filters.",
      );
  }
  const items: TrackerItem[] = [];
  let bytes = 0;
  let nodes = 4;
  const skipped: string[] = [];
  const skip = (id: string) => {
    if (items.length || skipped.length === limit) return false;
    const extra = jsonBytes(id) + (skipped.length ? 1 : 13);
    if (bytes + extra > MAX_OUTPUT_BYTES - 256) return false;
    bytes += extra;
    nodes += skipped.length ? 1 : 2;
    skipped.push(id);
    return true;
  };
  while (offset < records.length && items.length < limit) {
    const shown = item(state, records[offset]!, ids);
    const count = outputNodes(shown);
    if (nodes + count > MAX_OUTPUT_NODES) {
      if (count + 4 <= MAX_OUTPUT_NODES || !skip(shown.id)) break;
      offset++;
      continue;
    }
    const size = jsonBytes(shown) + (items.length ? 1 : 0);
    if (bytes + size > MAX_OUTPUT_BYTES - 256) {
      const envelope =
        offset + 1 < records.length
          ? { items: [], truncated: true, next: cursor(offset + 1) }
          : { items: [], truncated: false };
      if (bytes + size + jsonBytes(envelope) > MAX_OUTPUT_BYTES) {
        if (size + jsonBytes(envelope) <= MAX_OUTPUT_BYTES || !skip(shown.id))
          break;
        offset++;
        continue;
      }
    }
    items.push(shown);
    bytes += size;
    nodes += count;
    offset++;
  }
  const page = skipped.length ? { items, skipped } : { items };
  return offset < records.length
    ? { ...page, truncated: true, next: cursor(offset) }
    : { ...page, truncated: false };
}
/** `id` and `dependsOn` are stored ids; `given` is the id as the caller wrote it. */
function update(
  state: LeaseStateClient,
  input: UpdateItemInput,
  ids: Ids,
  given: string,
): TrackerItem {
  const value = stored(get(state, input.id, given));
  const declarations = normalizeFileDeclarations(input);
  if (!declarations.ok) fail("INPUT_INVALID", declarations.message);
  checkKind(input.kind);
  if (
    value.kind === "epic" &&
    value.status === "open" &&
    input.kind !== undefined &&
    input.kind !== "epic"
  ) {
    const children = state
      .list("issue:")
      .filter(
        (record) =>
          stored(record).parent === input.id &&
          stored(record).status === "open",
      ).length;
    if (children)
      fail(
        "INPUT_CONFLICT",
        `Cannot demote open epic ${given} with ${children} open children; close or reparent them first`,
      );
  }
  const readSet = input.dependsOn
    ? [...validateDependencies(state, input.id, input.dependsOn, ids)]
    : [];
  const { id, expectRevision, parent, ...patch } = input;
  const next = { ...value, ...patch, ...declarations.patch };
  if (parent === null) delete next.parent;
  else if (parent !== undefined) {
    const target = ids.stored(parent);
    readSet.push(...validateDependencies(state, id, [target], ids, true));
    Object.assign(next, { parent: target });
  }
  boundedItem(state, next, expectRevision + 1, ids);
  return item(
    state,
    persist(state, key(id), next, expectRevision, undefined, readSet),
    ids,
  );
}
const COMMENTS_PAGE_BYTES = 1_044_480;
function appended(
  state: LeaseStateClient,
  prefix: string,
): readonly StateRecord[] {
  // Successful create-if-absent appends allocate successive numeric suffixes.
  return state
    .list(prefix)
    .toSorted(
      (a, b) =>
        (Number(a.key.slice(prefix.length)) || 0) -
        (Number(b.key.slice(prefix.length)) || 0),
    );
}
const CALL_WINDOW = 30 * 3600_000;
/** Release reads the whole index to check flags: 32 MiB covers about 750,000 tracked files. */
const RELEASE_INDEX_OUTPUT_BYTES = 33554432;
const HIDDEN_INDEX_FLAG = /^[a-zS]/;
const hiddenIndexPaths = (output: string) =>
  output
    .split("\0")
    .filter((entry) => HIDDEN_INDEX_FLAG.test(entry))
    .map((entry) => entry.slice(2));
function callBudget(state: LeaseStateClient, ids: Ids, given: string) {
  let id = ids.stored(given);
  const visited = new Set<string>();
  for (;;) {
    if (visited.has(id)) fail("INPUT_CONFLICT", "Issue parent cycle");
    visited.add(id);
    const parent = stored(
      get(state, id, visited.size === 1 ? given : ids.shown(id)),
    ).parent;
    if (parent === undefined) break;
    id = parent;
  }
  const comments = appended(state, `comment:${id}:`);
  const calls = comments.filter(
    (record) => typeof (record.value as { call?: unknown }).call === "number",
  );
  const stop =
    (calls[0] ? Date.parse(calls[0].updatedAt) : state.now()) + CALL_WINDOW;
  return {
    id,
    comments,
    used: calls.length,
    stop,
    minutes: Math.floor((stop - state.now()) / 60_000),
  };
}
function recovery(comments: readonly StateRecord[]): RecoveryPoint | undefined {
  const record = comments.findLast(
    (record) =>
      (record.value as { checkpoint?: Checkpoint }).checkpoint !== undefined,
  );
  if (!record) return undefined;
  return {
    ...(record.value as { checkpoint: Checkpoint }).checkpoint,
    time: record.updatedAt,
    commentId: record.key,
  };
}
function grant(
  state: LeaseStateClient,
  id: string,
  lease: ReturnType<LeaseStateClient["acquire"]>,
  ids: Ids,
): LeaseGrant {
  const read = state.lease(key(id));
  const identity = ({ actor, session }: LeaseHolder): unknown =>
    session.device === undefined
      ? { actor, id: session.id }
      : { device: session.device, id: session.id };
  // A replay returns the original expiry even if a later renewal extended the current lease.
  if (
    !read ||
    read.generation !== lease.generation ||
    canonical(identity(read.holder)) !== canonical(identity(lease.holder))
  )
    fail("INTERNAL", "Accepted lease did not match its readback");
  return {
    id: ids.shown(id),
    generation: lease.generation,
    expiresAt: lease.expiresAt,
  };
}
const required = [
  "Goal",
  "Acceptance test",
  "Files",
  "Forbidden actions",
  "Stop point",
  "Prior art",
];
function briefProblems(text: string): string[] {
  const lines = text
    .replace(/^\uFEFF/, "")
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .split(/\r?\n/);
  let start = 0;
  if (lines[0] === "---") {
    const end = lines.indexOf("---", 1);
    if (end < 0) return ["brief frontmatter is not closed"];
    start = end + 1;
  }
  const bodies = new Map<string, string[]>();
  const hidden = new Set<number>();
  let current: string | undefined;
  let fence: { char: string; length: number } | undefined;
  for (const line of lines.slice(start)) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (
        marker &&
        marker[1]![0] === fence.char &&
        marker[1]!.length >= fence.length &&
        marker[2]!.trim() === ""
      )
        fence = undefined;
      else if (current) bodies.get(current)?.push(line);
      if (current === "Acceptance test" && fence)
        hidden.add(bodies.get(current)!.length - 1);
      continue;
    }
    if (marker && !(marker[1]![0] === "`" && marker[2]!.includes("`"))) {
      fence = { char: marker[1]![0]!, length: marker[1]!.length };
      continue;
    }
    const heading = line.match(/^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (heading && heading[1]!.length <= 2) {
      current = heading[1] === "##" ? heading[2] : undefined;
      if (current && !bodies.has(current)) bodies.set(current, []);
    } else if (current) bodies.get(current)?.push(line);
  }
  if (
    required.every((name) =>
      bodies.get(name)?.some((line) => /[\p{L}\p{N}]/u.test(line)),
    )
  ) {
    const columns = "Case|Input|Status|Exit|Eligibility|Unchanged".split("|");
    const visible = (bodies.get("Acceptance test") ?? []).map((line, index) =>
      hidden.has(index) ? "" : line,
    );
    const rows = visible.map((line) =>
      line
        .trim()
        .replace(/^\||(?<!\\)\|$/g, "")
        .split(/(?<!\\)\|/)
        .map((cell) => cell.trim()),
    );
    let first: string | undefined;
    for (let at = 1; at < rows.length; at++) {
      const row = rows[at]!;
      if (
        row.length < 2 ||
        row.length !== rows[at - 1]!.length ||
        !row.every((cell) => /^:?-+:?$/.test(cell))
      )
        continue;
      const header = rows[at - 1]!.map((cell) => cell.toLowerCase());
      const missing = columns.filter(
        (name) => !header.includes(name.toLowerCase()),
      );
      const end = visible.findIndex(
        (line, index) => index > at && !line.includes("|"),
      );
      const problem = missing.length
        ? "brief acceptance table is missing columns: " + missing.join(", ")
        : rows
              .slice(at + 1, end < 0 ? undefined : end)
              .some((cells) => cells[0])
          ? undefined
          : "brief acceptance table has no rows";
      if (!problem) return [];
      first ??= problem;
    }
    return [
      first ??
        "brief Acceptance test section requires a table with columns: " +
          columns.join(", "),
    ];
  }
  return required
    .filter(
      (name) => !bodies.get(name)?.some((line) => /[\p{L}\p{N}]/u.test(line)),
    )
    .map((name) => `brief requires non-empty section: ${name}`);
}

const registryPath = "forge-lanes.json";
const registryLock = "forge-lanes-registry.lock";
function acquireRegistry(files: FilesService, command: string) {
  try {
    return files.lock([registryLock], { recoverDeadOwner: true });
  } catch {
    let owner = "";
    try {
      const marker = files
        .list(registryLock, 2, "common")
        .find((name) => /^owner-\d+-/.test(name));
      if (marker) owner = " by PID " + marker.split("-")[1];
    } catch {
      owner = "";
    }
    fail(
      "INPUT_CONFLICT",
      `Lane registry is locked${owner}; inspect ${registryLock}, then retry forge lane ${command}`,
    );
  }
}
const ENV_CORE = ["PATH", "PATHEXT", "SystemRoot", "windir", "ComSpec"];
const ENV_HOME = ["HOME", "USERPROFILE"];
const ENV_TEMP = ["TEMP", "TMP", "TMPDIR"];
const ENV_ROAMING = ["APPDATA", "LOCALAPPDATA"];
const ENV_SSH = ["SSH_AUTH_SOCK"];
const ENV_GITHUB = [...GH_ENV];
const PROBE_ENV = [...ENV_CORE, ...ENV_HOME];
const RELEASE_ENV = [...ENV_CORE, ...ENV_TEMP, ...ENV_HOME];
const START_ENV = [...RELEASE_ENV, ...ENV_ROAMING, ...ENV_SSH];
const GITHUB_ENV = [...RELEASE_ENV, ...ENV_ROAMING, ...ENV_GITHUB];
const CLOSE_ENV = [...START_ENV, ...ENV_GITHUB];
type LaneLock = ReturnType<FilesService["lock"]>;
function porcelain(
  fields: readonly string[],
  name: string,
): string | undefined {
  return fields
    .find((field) => field.startsWith(`${name} `))
    ?.slice(name.length + 1);
}
function laneKey(id: string, attempt?: string): string {
  return attempt === undefined ? id : `${id}:${attempt}`;
}
function findLane(lanes: readonly Lane[], id: string): Lane | undefined {
  return lanes.find((row) => laneIdentity(row) === id);
}
function dropLane(
  files: FilesService,
  saved: { text: string | null; lanes: Lane[] },
  id: string,
): void {
  files.write(
    registryPath,
    JSON.stringify(
      saved.lanes.filter((row) => laneIdentity(row) !== id),
      null,
      2,
    ) + "\n",
    { area: "common", expected: saved.text },
  );
}
function heldRunLock(
  files: FilesService,
  names: Iterable<string>,
): string | undefined {
  for (const name of names) {
    const path = `forge-lane-${name}.lock`,
      info = files.inspect(path, "common");
    if (
      info &&
      (info.regular ? info.size > 0 : files.list(path, 10, "common").length > 0)
    )
      return path;
  }
  return undefined;
}
function releaseLocks(first: LaneLock | undefined, second: LaneLock): void {
  try {
    first?.release();
  } finally {
    second.release();
  }
}
function laneFiles(services: unknown): FilesService {
  const files = (services as { files?: FilesService }).files;
  if (!files) fail("UNAVAILABLE", "Lane operations require the files service");
  return files;
}
function laneRegistry(
  files: FilesService,
  refuse: typeof fail = fail,
): {
  text: string | null;
  lanes: Lane[];
} {
  const text = files.read(registryPath, 1_048_576, "common") ?? null;
  let value: unknown;
  try {
    value = text === null ? [] : JSON.parse(text);
  } catch {
    refuse("INPUT_INVALID", "Repair the invalid lane registry before retrying");
  }
  if (
    !Array.isArray(value) ||
    !value.every(
      (row: unknown) =>
        row !== null &&
        typeof row === "object" &&
        ["issue", "worktree", "branch", "brief"].every(
          (field) =>
            typeof (row as Record<string, unknown>)[field] === "string",
        ) &&
        (!("base" in row) || typeof row.base === "string") &&
        (!("attempt" in row) ||
          (typeof row.attempt === "string" &&
            /^attempt-[1-9][0-9]*$/.test(row.attempt))) &&
        (!("issueId" in row) ||
          (typeof row.issueId === "string" && /^work-\d+$/.test(row.issueId))),
    )
  )
    refuse("INPUT_INVALID", "Repair the invalid lane registry before retrying");
  return { text, lanes: value as Lane[] };
}
/**
 * A registered lane holds a slot against the lane cap while its issue is open or still leased. A
 * lane whose issue is closed with no live lease needs nothing more from its owner, and a lane whose
 * issue cannot be found keeps its slot.
 */
function holdsSlot(state: LeaseStateClient, lane: Lane): boolean {
  if (lane.attempt !== undefined) return true;
  const id = laneIssueIdentity(lane),
    record = state.get(key(id));
  return (
    !record || stored(record).status === "open" || live(state, id) !== undefined
  );
}
// Released attempts hold no slot only when both registration and remaining files are gone.
async function activeAttemptLanes(
  services: unknown,
  lanes: Lane[],
  signal: AbortSignal,
  deadline: number,
): Promise<Lane[]> {
  const state = client(services);
  const released = (lane: Lane) =>
    lane.attempt !== undefined &&
    state.lease(key(`attempt:${laneIssueIdentity(lane)}:${lane.attempt}`))
      ?.releasedAt !== undefined;
  if (!lanes.some(released)) return lanes;
  const bound = services as {
    process?: ProcessService;
    environment?: EnvironmentService;
  };
  if (!bound.process || !bound.environment) return lanes;
  const env = bound.environment.select(PROBE_ENV);
  const git = bound.process.resolve("git", env);
  if (git.kind !== "resolved") return lanes;
  try {
    const result = await bound.process.run(
      git,
      ["worktree", "list", "--porcelain", "-z"],
      {
        cwd: laneFiles(services).root,
        env,
        signal,
        timeoutMs: Math.max(
          1,
          Math.min(20000, deadline - laneClock(services)()),
        ),
        maxOutputBytes: 262144,
      },
    );
    if (
      result.exitCode !== 0 ||
      result.timedOut ||
      result.truncated ||
      result.outputEvidence?.stdout.complete === false
    )
      return lanes;
    const path = (value: string) =>
      bound.environment!.platform === "win32"
        ? slash(value).toLowerCase()
        : slash(value);
    const present = result.stdout
      .split("\0\0")
      .filter(
        (row) =>
          !row.split("\0").some((field) => field.startsWith("prunable ")),
      )
      .map((row) => path(porcelain(row.split("\0"), "worktree") ?? ""));
    const checkout = result.stdout.split("\0")[0]?.slice(9) ?? "";
    if (!result.stdout.startsWith("worktree ")) return lanes;
    const active: Lane[] = [];
    for (const lane of lanes) {
      if (
        released(lane) &&
        !present.includes(path(lane.worktree)) &&
        path(lane.worktree).startsWith(`${path(checkout)}/.worktrees/`) &&
        !slash(lane.worktree).split("/").includes("..") &&
        !/\p{Cc}/u.test(lane.worktree)
      ) {
        // Without exclude rules, ls-files includes ignored, untracked and clean tracked files.
        const remaining = await bound.process.run(
          git,
          [
            "ls-files",
            "--cached",
            "--others",
            "--directory",
            "--no-empty-directory",
            "-z",
            "--",
            slash(lane.worktree).slice(slash(checkout).length + 1),
          ],
          {
            cwd: checkout,
            env,
            signal,
            timeoutMs: Math.max(
              1,
              Math.min(20000, deadline - laneClock(services)()),
            ),
            maxOutputBytes: 262144,
          },
        );
        if (
          remaining.exitCode === 0 &&
          !remaining.timedOut &&
          !remaining.truncated &&
          remaining.outputEvidence?.stdout.complete !== false &&
          remaining.stdout.length === 0
        )
          continue;
      }
      active.push(lane);
    }
    return active;
  } catch {
    return lanes;
  }
}
// The branch lanes start from and land on: the configured base, else the
// remote default branch, else main.
async function laneMainBranch(
  config: unknown,
  originHead: () => Promise<string>,
): Promise<string> {
  const name =
    (config as WorkConfig | undefined)?.lanes?.base ??
    ((await originHead()).replace(/^refs\/remotes\/origin\//, "") || "main");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(name))
    fail("INPUT_INVALID", "Invalid lane base");
  return name;
}

// Private refs live in one namespace. Naming a destination does not switch off
// the configured fetch mappings, so these flags keep the fetch from also moving
// remote-tracking branches, following tags, pruning or fetching submodules
// (which would not get the empty refmap).
const PRIVATE_FETCH_FLAGS = [
  "--refmap=",
  "--no-tags",
  "--no-prune",
  "--no-recurse-submodules",
];
const PRIVATE_REF_MAX_AGE_MS = 3600000;
const PRIVATE_REF_SWEEP_PROBES = 32;
const PRIVATE_REF =
  /^refs\/forge\/lane-(?:close|base)\/(\d+)-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
// Lane time comes from an optional clock service, so a test can move it without
// touching the global Date. No clock is provided in production.
const gitStep = (args: readonly string[]): string => {
  const [command = "", ...tail] = args[0] === "-C" ? args.slice(2) : args;
  const words =
    command === "worktree" && tail[0] ? [command, tail[0]] : [command];
  return [
    ...words,
    ...tail.filter((arg) => /^--?[a-z][a-z-]*$/.test(arg)),
  ].join(" ");
};
function laneClock(services: unknown): () => number {
  const clock = (services as { clock?: { now?: () => number } }).clock;
  return () => clock?.now?.() ?? Date.now();
}
function privateRefName(
  kind: "lane-close" | "lane-base",
  id: string,
  now: number,
): string {
  return `refs/forge/${kind}/${now}-${id}`;
}
// A call holds this lock for as long as its private ref exists, so the sweep
// can tell a live call from a leftover without trusting any clock.
function privateRefLock(id: string): string {
  return `forge-lane-ref-${id}.lock`;
}
// A lock that cannot be taken, for any reason, counts as live: the ref is kept.
// A dead owner's lock is recovered by the probe, which releases it at once.
function ownerIsLive(files: FilesService, id: string): boolean {
  let probe: ReturnType<FilesService["lock"]>;
  try {
    probe = files.lock([privateRefLock(id)], { recoverDeadOwner: true });
  } catch {
    return true;
  }
  try {
    probe.release();
  } catch {
    // The probe got the lock, so no call holds it.
  }
  return false;
}
// Cleanup never throws and never reads the call's deadline or signal: a
// cancelled call must still report its own error. If the process service
// refuses the call, the next lane command sweeps the ref.
async function bestEffortGit(
  executor: ProcessService,
  git: Parameters<ProcessService["run"]>[0],
  cwd: string,
  env: Readonly<Record<string, string>>,
  args: string[],
  stdin?: string,
): Promise<string | undefined> {
  try {
    const result = await executor.run(git, args, {
      cwd,
      env,
      timeoutMs: 5000,
      maxOutputBytes: 65536,
      ...(stdin === undefined ? {} : { stdin }),
    });
    return result.exitCode === 0 && !result.timedOut
      ? result.stdout.trim()
      : undefined;
  } catch {
    return undefined;
  }
}
// Runs after the ref is deleted. A failing release never replaces the call's own error.
function releaseRefLock(lock: ReturnType<FilesService["lock"]>): void {
  try {
    lock.release();
  } catch {
    // The next sweep recovers a lock whose owner is gone.
  }
}
async function dropPrivateRefs(
  executor: ProcessService,
  git: Parameters<ProcessService["run"]>[0],
  cwd: string,
  env: Readonly<Record<string, string>>,
  refs: string[],
  batch = false,
): Promise<void> {
  if (
    batch &&
    refs.length > 1 &&
    (await bestEffortGit(
      executor,
      git,
      cwd,
      env,
      ["update-ref", "--no-deref", "-z", "--stdin"],
      refs.map((ref) => `delete ${ref}\0\0`).join(""),
    )) !== undefined
  )
    return;
  for (const ref of refs)
    // --no-deref: a symbolic ref must be removed itself, never its target.
    await bestEffortGit(executor, git, cwd, env, [
      "update-ref",
      "-d",
      ref,
      "--no-deref",
    ]);
}
// Removes private refs a cancelled or timed-out call left behind: those named
// <ms>-<uuid> whose time is more than an hour from now, in either direction,
// and whose call no longer holds its lock. The lock decides liveness, because
// the time comes from the clock of whichever process made the ref. Run this
// before taking this call's own ref lock: a probe takes one more lock.
async function sweepPrivateRefs(
  executor: ProcessService,
  git: Parameters<ProcessService["run"]>[0],
  cwd: string,
  env: Readonly<Record<string, string>>,
  now: number,
  files: FilesService,
  randomId: string,
): Promise<void> {
  const listed =
    (await bestEffortGit(executor, git, cwd, env, [
      "for-each-ref",
      "--format=%(refname)",
      "refs/forge/lane-close/",
      "refs/forge/lane-base/",
    ])) ?? "";
  const candidates = listed.split(/\r?\n/).flatMap((ref) => {
    const match = PRIVATE_REF.exec(ref);
    return match !== null &&
      Math.abs(now - Number(match[1])) > PRIVATE_REF_MAX_AGE_MS
      ? [{ ref, id: match[2]! }]
      : [];
  });
  if (!candidates.length) return;
  // Rotate the bounded window using the call UUID, without persisting a cursor.
  const offset =
    (Number.parseInt(randomId.slice(0, 8), 16) >>> 0) % candidates.length;
  const stale: string[] = [];
  for (
    let index = 0;
    index < Math.min(PRIVATE_REF_SWEEP_PROBES, candidates.length);
    index++
  ) {
    const candidate = candidates[(offset + index) % candidates.length]!;
    if (!ownerIsLive(files, candidate.id)) stale.push(candidate.ref);
  }
  await dropPrivateRefs(executor, git, cwd, env, stale);
}

function laneIdentity(lane: Lane): string {
  return laneKey(laneIssueIdentity(lane), lane.attempt);
}
function laneIssueIdentity(lane: Lane): string {
  // Registry ids belong to this project; legacy writers stored a display prefix.
  const number = QUALIFIED.exec(lane.issue)?.[2];
  if (!number) fail("INPUT_INVALID", "Invalid issue identity in lane registry");
  return lane.issueId ?? `${STORED}${number}`;
}
function closeJournal(
  files: FilesService,
  id: string,
  lane?: Lane,
  attempt?: string,
) {
  const suffix = id.slice(STORED.length);
  const name =
    attempt !== undefined
      ? (files
          .list(".", 1024, "common")
          .find(
            (name) =>
              name.startsWith("forge-attempt-close-") &&
              name.endsWith(`-${suffix}-${attempt}.json`),
          ) ?? `forge-attempt-close-${lane?.issue ?? id}-${attempt}.json`)
      : lane
        ? `forge-lane-close-${lane.issue}.json`
        : files
            .list(".", 1024, "common")
            .find(
              (name) =>
                /^forge-lane-close-.+-\d+\.json$/.test(name) &&
                name.endsWith(`-${suffix}.json`),
            );
  const text = name ? files.read(name, 262144, "common") : undefined;
  const value: unknown = text === undefined ? undefined : JSON.parse(text);
  if (
    value !== undefined &&
    (!value || typeof value !== "object" || Array.isArray(value))
  )
    fail("INPUT_INVALID", "Invalid close journal");
  return {
    name: name ?? `forge-lane-close-${id}.json`,
    value: value as Record<string, unknown> | undefined,
  };
}
function pendingCloseWorktree(
  recorded: string,
  derived: string,
  suffix: string,
): string {
  const folder =
    /(?:^|[\\/])\.worktrees[\\/]([a-z0-9]+(?:-[a-z0-9]+)*)[\\/]?$/.exec(
      recorded,
    )?.[1];
  return `.worktrees/${folder?.endsWith(suffix) ? folder : derived}`;
}
function pendingCloseList(files: FilesService, ids: Ids): PendingClose[] {
  const rows: PendingClose[] = [],
    seen = new Set<string>();
  const list = (files as { list?: FilesService["list"] }).list;
  if (list === undefined) return rows;
  let names: readonly string[];
  try {
    names = list(".", 1024, "common");
  } catch (error) {
    const failure = error as {
      code?: unknown;
      error?: { code?: unknown };
    };
    if (failure.error?.code === "INPUT_INVALID" || failure.code === "ENOENT")
      return rows;
    throw error;
  }
  for (const name of [...names].sort()) {
    const attemptMatch =
        /^forge-attempt-close-.+-(\d+)-(attempt-[1-9]\d*)\.json$/.exec(name),
      laneMatch = /^forge-lane-close-.+-(\d+)\.json$/.exec(name),
      match = attemptMatch ?? laneMatch;
    if (!match) continue;
    const attempt = attemptMatch?.[2],
      stored = `${STORED}${match[1]}`,
      identity = `${stored}:${attempt ?? ""}`;
    if (seen.has(identity)) continue;
    let value: unknown;
    try {
      value = JSON.parse(files.read(name, 262144, "common") ?? "");
    } catch {
      continue;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const journal = value as Record<string, unknown>,
      worktree = journal.worktree,
      noPr = journal.noPr === true,
      pr =
        typeof journal.pr === "number" &&
        Number.isInteger(journal.pr) &&
        journal.pr > 0
          ? journal.pr
          : undefined;
    if (typeof worktree !== "string" || (!noPr && pr === undefined)) continue;
    const hosted = journal.hostedEvidence === true,
      dropped = typeof journal.dropped === "string" ? journal.dropped : "",
      receipt = typeof journal.receipt === "string" ? journal.receipt : "";
    if (!noPr && !hosted && dropped === "" && receipt === "") continue;
    seen.add(identity);
    const issue = ids.shown(stored),
      tail = attempt === undefined ? "" : `-${attempt}`,
      evidence = hosted
        ? ["--hosted-evidence"]
        : dropped || noPr
          ? ["--dropped", "<dropped>"]
          : ["--receipt", "<receipt>"];
    rows.push({
      issue,
      ...(attempt === undefined ? {} : { attempt }),
      ...(noPr || pr === undefined ? {} : { pr }),
      worktree: pendingCloseWorktree(
        worktree,
        `${issue}${tail}`,
        `-${match[1]}${tail}`,
      ),
      resume: [
        "forge",
        "lane",
        "close",
        issue,
        ...(attempt === undefined ? [] : ["--attempt", attempt]),
        ...(noPr ? ["--no-pr"] : ["--pr", String(pr)]),
        ...evidence,
        ...(journal.keepOpen === true ? ["--keep-open"] : []),
        ...(journal.setAside ? ["--set-aside"] : []),
        ...(journal.discardIgnored === true ? ["--discard-ignored"] : []),
      ],
      ...(hosted ? {} : { resumeNote: CLOSE_JOURNAL_VALUE_NOTE }),
    });
  }
  return rows;
}
function repositoryPin(url: string): string | undefined {
  const text = url
      .trim()
      .replace(/\/+$/, "")
      .replace(/\.git$/i, ""),
    https =
      /^https:\/\/(?:[^/@\s]+@)?([^/\s]+)\/([^/\s]+)\/([^/\s]+?)(?:\/pull\/\d+)?$/.exec(
        text,
      ),
    ssh =
      /^(?:git@([^:\s]+):|ssh:\/\/(?:[^/@\s]+@)?([^/\s]+)\/)([^/\s]+)\/([^/\s]+)$/.exec(
        text,
      ),
    parts = https
      ? [https[1], https[2], https[3]]
      : ssh
        ? [ssh[1] ?? ssh[2], ssh[3], ssh[4]]
        : undefined;
  return parts?.every((part) => part !== undefined && part !== "")
    ? parts.join("/").toLowerCase()
    : undefined;
}
function slash(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/$/, "");
}
function laneWorktreePath(worktree: string, missing = "[lane path]"): string {
  const normalized = slash(worktree),
    marker = normalized.lastIndexOf("/.worktrees/");
  return marker === -1 ? missing : normalized.slice(marker + 1);
}
function redactLanePathText(
  text: string,
  worktree: string,
  checkout: string,
  windows: boolean,
): string {
  const normalizedWorktree = slash(worktree),
    lanePath = laneWorktreePath(worktree),
    escapeRegExp = (value: string) =>
      value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let redacted = text;
  for (const [path, replacement] of [
    [worktree, lanePath],
    [normalizedWorktree, lanePath],
    [checkout, "[checkout path]"],
    [slash(checkout).replace(/\/+$/, ""), "[checkout path]"],
  ] as const)
    if (path)
      redacted = redacted.replace(
        new RegExp(escapeRegExp(path), windows ? "gi" : "g"),
        () => replacement,
      );
  return redacted;
}
function briefPath(
  files: FilesService,
  path: string,
  windows: boolean,
): string {
  const root = slash(files.root),
    given = slash(path);
  const fold = (value: string) => (windows ? value.toLowerCase() : value);
  return fold(given).startsWith(fold(root) + "/")
    ? given.slice(root.length + 1)
    : given;
}
/*
 * Lane autopilot, post-merge tail (forge-885 S1). A block runs as one source file with no require,
 * so this lives here rather than in its own module. `lane.next` rebuilds its view from primary
 * facts (GitHub, the lane registry, receipts, issues) plus the journal at `autopilot:<id>`; it
 * never trusts the journal for a gate. The journal only remembers what Forge cannot read itself.
 */
type ActionStep = "receipt" | "close" | "issues" | "rebuild" | "unwatch";
type Journal = {
  id: string;
  pr: number;
  url: string;
  head: string;
  mergeCommit: string;
  branch: string;
  named: string[];
  step: ActionStep | "done";
  action?: { n: number; step: ActionStep; target?: string };
  receipt?: string;
  recorded: {
    rebuild?: { exitCode: number; argv?: string[] };
    unwatch?: { done: true };
  };
  counters: { actions: number; records: number };
};
type TailPull = {
  state: "OPEN" | "CLOSED" | "MERGED";
  headRefOid: string;
  headRefName: string;
  mergeCommit: string | null;
  url: string;
};
/** Append-only history; a repeat of the newest event is not written again. */
function emit(
  state: LeaseStateClient,
  id: string,
  type: string,
  detail: unknown,
): void {
  const prefix = `autopilot-event:${id}:`;
  const all = appended(state, prefix);
  const last = all.at(-1)?.value as
    { type?: string; detail?: unknown } | undefined;
  if (last?.type === type && canonical(last.detail) === canonical(detail))
    return;
  persist(
    state,
    `${prefix}${all.length + 1}`,
    { id, type, at: stamp(state), detail },
    0,
  );
}
function githubTool(bound: {
  process?: ProcessService;
  environment?: EnvironmentService;
}) {
  if (!bound.process || !bound.environment)
    fail("UNAVAILABLE", "Lane next needs process and environment services");
  const env = bound.environment.select(GITHUB_ENV);
  const gh = bound.process.resolve("gh", env);
  if (gh.kind !== "resolved")
    fail("UNAVAILABLE", "Install gh and put it on PATH");
  return { proc: bound.process, env, gh };
}
const rawText = (raw: unknown): string =>
  typeof raw === "string" ? raw : JSON.stringify(raw);
const pullNumber = (url: string | undefined): number =>
  Number(/\/pull\/(\d+)\/?$/.exec(url ?? "")?.[1] ?? 0);
function deliveryLinks(state: LeaseStateClient, id: string): LinkInput[] {
  return appended(state, `link:${id}:`)
    .map((row) => row.value as LinkInput)
    .filter((link) => link.relation === "delivers");
}
function recoveryOf(
  state: LeaseStateClient,
  id: string,
): RecoveryPoint | undefined {
  return recovery(appended(state, `comment:${id}:`));
}
async function readPull(
  call: { signal: AbortSignal; deadline: number },
  bound: { process?: ProcessService; environment?: EnvironmentService },
  cwd: string,
  target: string,
): Promise<TailPull | string> {
  const { proc, env, gh } = githubTool(bound);
  const remaining = call.deadline - Date.now();
  if (remaining <= 0) fail("INVOCATION_TIMEOUT", "Lane next deadline expired");
  const result = await proc.run(
    gh,
    [
      "pr",
      "view",
      target,
      "--json",
      "state,headRefName,headRefOid,mergeCommit,url",
    ],
    {
      cwd,
      env,
      signal: call.signal,
      timeoutMs: Math.min(20000, remaining),
      maxOutputBytes: 65536,
    },
  );
  if (result.exitCode !== 0 || result.timedOut || result.truncated)
    fail("UNAVAILABLE", "Could not read the PR from GitHub; retry");
  let value: unknown;
  try {
    value = JSON.parse(result.stdout);
  } catch {
    return result.stdout.slice(0, 500);
  }
  const row = value as Record<string, unknown> | null;
  const merge = row?.mergeCommit as { oid?: unknown } | null | undefined;
  if (
    typeof row !== "object" ||
    row === null ||
    !["OPEN", "CLOSED", "MERGED"].includes(row.state as string) ||
    typeof row.headRefName !== "string" ||
    !isCommit(row.headRefOid) ||
    typeof row.url !== "string" ||
    !(merge === null || merge === undefined || isCommit(merge.oid))
  )
    return result.stdout.slice(0, 500);
  return {
    state: row.state as TailPull["state"],
    headRefOid: row.headRefOid,
    headRefName: row.headRefName,
    mergeCommit: merge?.oid === undefined ? null : (merge.oid as string),
    url: row.url,
  };
}
function branchMismatch(
  pr: number,
  pull: TailPull,
  lane: Lane,
): [string, string, unknown] {
  return [
    `PR #${pr} is on ${pull.headRefName} but the lane is on ${lane.branch}`,
    "The PR is on a different branch than the lane. Check it and tell me what to do.",
    { lane: lane.branch, pr: pull.headRefName },
  ];
}
async function tailNext(call: HandlerCall<TailInput>): Promise<TailAction> {
  const { input, services, config } = call;
  const { state, ids, id } = issueTarget(services, config, input.id);
  const issue = issueView(state, ids, id, input.id);
  const files = laneFiles(services);
  const bound = services as {
    process?: ProcessService;
    environment?: EnvironmentService;
    receipts?: ReceiptsService;
  };
  const settings = (config as WorkConfig | undefined)?.lanes?.autopilot;
  const record = state.get(journalKey(id));
  const saved = record?.value as Journal | undefined;
  const budget = () => ({
    actions: saved?.counters.actions ?? 0,
    records: saved?.counters.records ?? 0,
  });
  const pause = (why: string, ask: string, raw: unknown): TailAction => {
    const quoted = rawText(raw);
    emit(state, id, "pause", { why, raw: quoted });
    return {
      lane: issue.id,
      step: saved?.step ?? "receipt",
      n: saved?.action?.n ?? 0,
      kind: "pause",
      why,
      expect: "an owner reply; Forge guesses nothing",
      budget: budget(),
      ask,
      raw: quoted,
    };
  };
  const links = deliveryLinks(state, id);
  const linked = pullNumber(links.at(-1)?.url);
  if (saved && input.pr !== undefined && input.pr !== saved.pr)
    return pause(
      `Journal is for PR #${saved.pr} but PR #${input.pr} was given`,
      "Which PR landed this lane? Forge keeps the journaled one until you say otherwise.",
      { journal: saved.pr, given: input.pr },
    );
  const pr = saved?.pr ?? input.pr ?? linked;
  if (!pr)
    return pause(
      `${issue.id} has no delivers link and no --pr was given`,
      "Which PR landed this lane? Run lane next again with --pr <n>.",
      { links: links.length },
    );
  const linkUrl = links.at(-1)?.url;
  const pull = await readPull(
    call,
    bound,
    files.root,
    saved?.url ??
      (linkUrl !== undefined && linked === pr ? linkUrl : String(pr)),
  );
  if (typeof pull === "string")
    return pause(
      `GitHub returned data for PR #${pr} that Forge cannot read`,
      "Check the PR by hand and tell me what to do.",
      pull,
    );
  if (pull.state === "OPEN" && !saved)
    return await mergeNext(call, {
      issue: issue.id,
      id,
      pr,
      linked,
      pull,
      state,
      files,
    });
  if (pull.state === "OPEN")
    return {
      lane: issue.id,
      step: saved?.step ?? "receipt",
      n: saved?.action?.n ?? 0,
      kind: "wait",
      why: `PR #${pr} is still OPEN; the tail starts after the merge`,
      expect: `PR #${pr} state MERGED`,
      budget: budget(),
    };
  if (pull.state !== "MERGED" || pull.mergeCommit === null)
    return pause(
      `PR #${pr} is ${pull.state} without a merge commit`,
      "This PR did not merge. Close the lane as dropped, or tell me what to do.",
      pull,
    );
  if (
    input.head !== undefined &&
    input.head.toLowerCase() !== pull.headRefOid.toLowerCase()
  )
    return pause(
      `Pinned head ${input.head} but GitHub shows ${pull.headRefOid}`,
      "The PR head moved after the merge gate. Check what landed and tell me how to go on.",
      { pinned: input.head, readback: pull.headRefOid },
    );
  let journal: Journal;
  if (saved) {
    if (
      saved.head !== pull.headRefOid ||
      saved.mergeCommit !== pull.mergeCommit ||
      saved.url !== pull.url
    )
      return pause(
        `GitHub readback differs from the journal for PR #${pr}`,
        "The merged PR no longer matches what this lane recorded. Check it and tell me how to go on.",
        {
          journal: { head: saved.head, mergeCommit: saved.mergeCommit },
          readback: { head: pull.headRefOid, mergeCommit: pull.mergeCommit },
        },
      );
    journal = cloneJournal(saved);
  } else {
    const checkpointHead = recoveryOf(state, id)?.head;
    const expected = input.head ?? checkpointHead;
    if (expected === undefined)
      return pause(
        `No expected head is recorded for ${issue.id}`,
        "Which head did the merge gate review? Run lane next again with --head <sha>.",
        { readback: pull.headRefOid, checkpoint: null },
      );
    if (expected.toLowerCase() !== pull.headRefOid.toLowerCase())
      return pause(
        `Expected head ${expected} but GitHub shows ${pull.headRefOid}`,
        "A different head merged than the one recorded. Check what landed and tell me how to go on.",
        {
          expected,
          source: input.head === undefined ? "checkpoint" : "--head",
          readback: pull.headRefOid,
        },
      );
    if (
      input.head !== undefined &&
      checkpointHead !== undefined &&
      input.head.toLowerCase() !== checkpointHead.toLowerCase()
    )
      return pause(
        `--head ${input.head} differs from the checkpoint head ${checkpointHead}`,
        "Which head did the merge gate review? Tell me which one is right.",
        { head: input.head, checkpoint: checkpointHead },
      );
    const lane = findLane(laneRegistry(files).lanes, id);
    if (!lane)
      return pause(
        `No recorded lane for ${issue.id}`,
        "This lane has no registry entry, so Forge cannot tell what to finish. Tell me what to do.",
        { issue: issue.id },
      );
    if (lane.branch !== pull.headRefName)
      return pause(...branchMismatch(pr, pull, lane));
    const windows =
      (bound.environment as { platform?: string } | undefined)?.platform ===
      "win32";
    let text: string | undefined;
    let unreadable = "the file does not exist";
    try {
      text = files.read(briefPath(files, lane.brief, windows), 262144);
    } catch (error) {
      unreadable = error instanceof Error ? error.message : String(error);
    }
    if (text === undefined)
      return pause(
        `The brief for ${issue.id} cannot be read: ${unreadable}`,
        "Forge reads the brief for issues to close with this lane. Run lane next from the main checkout, where the brief is readable, or restore the file.",
        { brief: lane.brief, reason: unreadable },
      );
    const named: string[] = [];
    for (const line of text.matchAll(/^\s*(?:also\s+)?closes?\s*:\s*(.+)$/gim))
      for (const token of line[1]!.split(/[\s,]+/).filter(Boolean)) {
        if (/^(?:none|n\/a)$/i.test(token)) continue;
        if (!QUALIFIED.test(token))
          return pause(
            `The brief names ${JSON.stringify(token)}, which is not an issue id`,
            "Fix the Closes line in the brief, or tell me which issues to close.",
            token,
          );
        const other = ids.stored(token);
        if (other !== id && !named.includes(other)) named.push(other);
      }
    journal = {
      id,
      pr,
      url: pull.url,
      head: pull.headRefOid,
      mergeCommit: pull.mergeCommit,
      branch: lane.branch,
      named,
      step: "receipt",
      recorded: {},
      counters: { actions: 0, records: 0 },
    };
  }
  const merge7 = journal.mergeCommit.slice(0, 7);
  const save = () => {
    if (canonical(journal) !== canonical(saved))
      persist(state, journalKey(id), journal, record?.revision ?? 0);
  };
  const give = (
    step: ActionStep,
    target: string | undefined,
    kind: "forge" | "run" | "harness",
    why: string,
    expect: string,
    argv: string[],
  ): TailAction => {
    const same =
      journal.action?.step === step && journal.action.target === target;
    const n = same ? journal.action!.n : (journal.action?.n ?? 0) + 1;
    if (!same) {
      journal.action = { n, step, ...(target ? { target } : {}) };
      journal.counters.actions = n;
      emit(state, id, "action", { step, n, ...(target ? { target } : {}) });
    }
    journal.step = step;
    save();
    return {
      lane: issue.id,
      step,
      n,
      kind,
      why,
      expect,
      budget: { ...journal.counters },
      argv,
    };
  };
  // Verify each step from primary facts before offering the next action.
  const checks = settings?.receiptChecks ?? [];
  if (!checks.length)
    return pause(
      "No receipt checks are configured",
      "Set blocks.work.config.lanes.autopilot.receiptChecks to the check names the gate requires, then run lane next again.",
      { receiptChecks: checks },
    );
  if (journal.receipt === undefined) {
    return give(
      "receipt",
      undefined,
      "forge",
      `In a verify checkout, run git fetch origin and git checkout --detach ${journal.mergeCommit}, then run the configured checks at the merge commit. Record the receipt id it prints.`,
      `a PASS receipt whose subject is ${journal.mergeCommit}`,
      ["forge", "check", "run", "--input", JSON.stringify({ checks })],
    );
  }
  let proof: ReturnType<ReceiptsService["get"]>;
  try {
    proof = bound.receipts?.get(journal.receipt);
  } catch (error) {
    return pause(
      `Receipt ${journal.receipt} failed its integrity check`,
      "The recorded receipt is damaged. Run the checks again at the merge commit and record the new id.",
      error instanceof Error ? error.message : String(error),
    );
  }
  if (
    !proof ||
    proof.status !== "PASS" ||
    proof.reason?.startsWith("TRACKED_INPUTS_DIRTY:") ||
    proof.subject !== journal.mergeCommit
  )
    return pause(
      `Receipt ${journal.receipt} is not a PASS at merge commit ${merge7}`,
      proof?.reason?.startsWith("TRACKED_INPUTS_DIRTY:")
        ? "Run the checks again at the merge commit on a clean tracked tree and record the new receipt id."
        : "Run the checks again at the merge commit and record the new receipt id.",
      proof ?? { receipt: journal.receipt, found: false },
    );
  const covered = proof.checked ?? [];
  const missing = checks.filter(
    (name) =>
      !covered.some((row) => row.name === name && row.status === "PASS"),
  );
  if (missing.length)
    return pause(
      `Receipt ${journal.receipt} does not pass every configured check: missing ${missing.join(", ")}`,
      "Run all the configured checks at the merge commit and record the new receipt id.",
      { receipt: journal.receipt, covers: covered, missing },
    );
  const receipts = bound.receipts;
  if (
    issue.status !== "closed" &&
    receipts !== undefined &&
    typeof receipts.supersededBy === "function"
  ) {
    const blocker = receipts.supersededBy(journal.receipt);
    if (blocker)
      return pause(
        `Receipt ${journal.receipt} is superseded by newer receipt ${blocker.id} (${blocker.status})`,
        "Run the checks again at the merge commit and record the new receipt id.",
        {
          receipt: journal.receipt,
          supersededBy: blocker.id,
          supersededStatus: blocker.status,
        },
      );
  }
  const registered = laneRegistry(files).lanes.some(
    (row) => laneIdentity(row) === id,
  );
  if (issue.status === "closed" && issue.receipt !== journal.receipt)
    return pause(
      `${issue.id} is closed with receipt ${issue.receipt ?? "none"}, not ${journal.receipt}`,
      "The issue was closed by something else. Check it and tell me how to go on.",
      { closedWith: issue.receipt ?? null, expected: journal.receipt },
    );
  if (issue.status !== "closed" || registered)
    return give(
      "close",
      undefined,
      "forge",
      `Claim the issue first with forge issue claim ${issue.id}. Lane close links the PR, closes the issue and removes the lane.`,
      `${issue.id} closed with receipt ${journal.receipt} and its lane registry entry gone`,
      [
        "forge",
        "lane",
        "close",
        issue.id,
        "--pr",
        String(pr),
        "--receipt",
        journal.receipt,
      ],
    );
  const targets = [
    ...new Set([
      ...state
        .list("link:")
        .map((row) => row.value as LinkInput)
        .filter(
          (link) =>
            link.relation === "delivers" &&
            link.url.replace(/\/+$/, "") === journal.url.replace(/\/+$/, "") &&
            link.id !== id,
        )
        .map((link) => link.id),
      ...journal.named,
    ]),
  ];
  for (const target of targets) {
    const other = state.get(key(target));
    if (!other)
      return pause(
        `${ids.shown(target)} is named for closing but does not exist`,
        journal.named.includes(target)
          ? closingRepair(issue.id, ids.shown(target), journal.action?.n ?? 1)
          : "A delivers link names an issue that does not exist. Fix the link, then run lane next again.",
        target,
      );
    if (stored(other).status === "open")
      return give(
        "issues",
        target,
        "forge",
        `Claim ${ids.shown(target)} first. If it has no delivers link to ${journal.url}, add one with forge issue link ${ids.shown(target)} --relation delivers --url ${journal.url}.`,
        `${ids.shown(target)} closed`,
        [
          "forge",
          "issue",
          "close",
          ids.shown(target),
          "--receipt",
          journal.receipt,
          "--reason",
          `PR #${pr} merged as ${merge7}`,
        ],
      );
  }
  const rebuild = settings?.rebuild;
  if (rebuild) {
    const built = journal.recorded.rebuild;
    if (built && built.exitCode !== 0)
      return pause(
        `The runtime rebuild exited with ${built.exitCode}`,
        "The rebuild failed. Fix it and rerun, or tell me to skip it.",
        built,
      );
    if (built && canonical(built.argv ?? null) !== canonical(rebuild.argv))
      return pause(
        "The rebuild command changed after it was recorded",
        "Run the configured rebuild again and record its exit code.",
        { recorded: built.argv ?? null, configured: rebuild.argv },
      );
    if (!built)
      return give(
        "rebuild",
        undefined,
        "run",
        "Run the configured runtime rebuild, then record its exit code.",
        "recorded, not verified",
        [...rebuild.argv],
      );
  }
  if (!journal.recorded.unwatch)
    return give(
      "unwatch",
      undefined,
      "harness",
      `Run this and do the steps it returns, so the harness stops watching PR #${pr}.`,
      "recorded, not verified",
      ["forge", "agent", "wait", "--pr", String(pr), "--done"],
    );
  journal.step = "done";
  if (canonical(journal) !== canonical(saved)) {
    save();
    emit(state, id, "done", { pr });
  }
  return {
    lane: issue.id,
    step: "done",
    n: journal.action?.n ?? 0,
    kind: "done",
    why: `PR #${pr} is merged and the tail is finished. Verified from facts: receipt, close${targets.length ? ", other issues" : ""}. Recorded, not verified: ${rebuild ? "rebuild, " : ""}unwatch.`,
    expect: "nothing further",
    budget: { ...journal.counters },
  };
}
const cloneJournal = (journal: Journal): Journal =>
  JSON.parse(JSON.stringify(journal)) as Journal;
function closingRepair(id: string, target: string, action: number): string {
  const drop = { drop: target, reason: "<why>" };
  const replace = { replace: { from: target, to: "<id>" }, reason: "<why>" };
  const args =
    QUALIFIED.exec(id)?.[0] === id
      ? `${id} --action ${action} --result '${recordJson(drop)}'`
      : `--input '${recordJson({ id, action, result: JSON.stringify(drop) })}'`;
  return `Correct it with: forge lane record ${args} (or ${recordJson(replace)}), then run lane next again.`;
}
/*
 * Lane autopilot, merge step (forge-885 S4). While the PR is OPEN, `lane.next` re-reads every merge
 * condition from GitHub (never from the journal or an agent) and returns the merge action only when
 * all hold and a MERGE verdict is recorded for this exact head. The action is `forge pr merge`, which
 * runs the full gate again (receipt and door paths included) and pins squash and --match-head-commit.
 * Anything it cannot read, and a head that moved while it read, pauses.
 */
const CODEX_REVIEWER = "chatgpt-codex-connector[bot]";
const REVIEWER = /^[A-Za-z0-9][A-Za-z0-9-]*(?:\[bot\])?$/;
// Code defaults: the runtime only applies top-level schema defaults, so a nested key can be absent.
// Manifests and lock files match by file name at any depth (MANIFEST_FILE), not by one toolchain.
const DEFAULT_SECURITY_PATHS = [
  ".github/workflows",
  "src/core/trust",
  "src/adapters/fs",
  "src/adapters/process",
  "src/assembly/providers.ts",
  "templates/delivery",
];
const MANIFEST_FILE =
  /^(?:package\.json|[a-z]+\.lockb?|[a-z]+-lock\.(?:json|ya?ml)|[a-z]+-shrinkwrap\.json)$/;
const MERGE_QUERY =
  "query($owner:String!,$repo:String!,$n:Int!,$head:GitObjectID!){repository(owner:$owner,name:$repo){object(oid:$head){... on Commit{statusCheckRollup{contexts(first:100){pageInfo{hasNextPage} nodes{__typename ... on CheckRun{name status conclusion isRequired(pullRequestNumber:$n)} ... on StatusContext{context state isRequired(pullRequestNumber:$n)}}}}}} pullRequest(number:$n){reviewThreads(first:100){pageInfo{hasNextPage} nodes{isResolved}}}}}";
type MergeVerdict = {
  head: string;
  verdict: "MERGE" | "FIX";
  reviewer: string;
  at: string;
};
type MergeSettings = {
  readonly enabled?: boolean;
  readonly headReviewers?: readonly string[];
  readonly requiredChecks?: "github-required" | readonly string[];
  readonly securityLabels?: readonly string[];
  readonly securityPaths?: readonly string[];
};
class Unreadable extends Error {}
class HeadMoved extends Error {}
/** The PR is in another repository or host than this project; never merged automatically. */
class ForeignRepo extends Error {}
function parseJson(text: string, what: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Unreadable(`${what} is not JSON: ${text.slice(0, 200)}`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Unreadable(`${what} is not an object`);
  return value as Record<string, unknown>;
}
const listOf = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];
/** A stored verdict is trusted only when every field is present and well formed. */
function validVerdict(row: unknown): row is MergeVerdict {
  return (
    isMap(row) &&
    Object.keys(row).sort().join(",") === "at,head,reviewer,verdict" &&
    isCommit(row.head) &&
    (row.verdict === "MERGE" || row.verdict === "FIX") &&
    typeof row.reviewer === "string" &&
    row.reviewer.trim() !== "" &&
    typeof row.at === "string" &&
    Number.isFinite(Date.parse(row.at))
  );
}
/** Compare security paths the way a case-insensitive checkout sees them. */
const securityForm = (path: string): string =>
  path
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .toLowerCase();
async function readMergeFacts(
  call: { signal: AbortSignal; deadline: number },
  bound: { process?: ProcessService; environment?: EnvironmentService },
  cwd: string,
  pr: number,
  url: string,
  head: string,
  settings: MergeSettings | undefined,
): Promise<{ reasons: string[]; labels: string[]; paths: string[] }> {
  const { proc, env, gh } = githubTool(bound);
  const run = async (args: string[]): Promise<string> => {
    const remaining = call.deadline - Date.now();
    if (remaining <= 0)
      fail("INVOCATION_TIMEOUT", "Lane next deadline expired");
    const result = await proc.run(gh, args, {
      cwd,
      env,
      signal: call.signal,
      timeoutMs: Math.min(20000, remaining),
      maxOutputBytes: 65536,
    });
    if (
      result.exitCode !== 0 ||
      result.timedOut ||
      result.truncated ||
      (result.outputEvidence &&
        (!result.outputEvidence.stdout.complete ||
          !result.outputEvidence.stderr.complete))
    )
      throw new Unreadable(
        `gh ${args.slice(0, 2).join(" ")} did not finish (exit ${result.exitCode})`,
      );
    return result.stdout;
  };
  const where = /^https:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/(\d+)$/.exec(url);
  if (!where || Number(where[4]) !== pr)
    throw new Unreadable(`PR url ${url} is not a pull request url`);
  const [, host = "", owner = "", repo = ""] = where;
  // `forge pr merge <n>` acts on this project's repository, so a PR elsewhere is never merged here.
  const origin = (await run(["repo", "view", "--json", "url", "--jq", ".url"]))
    .trim()
    .replace(/(?:\.git)?\/*$/, "")
    .toLowerCase();
  if (origin !== `https://${host}/${owner}/${repo}`.toLowerCase())
    throw new ForeignRepo(
      `PR #${pr} is at https://${host}/${owner}/${repo}, this project is ${origin || "unknown"}`,
    );
  const reasons: string[] = [];
  const named = (rows: unknown, key: string): string[] => {
    if (!Array.isArray(rows)) throw new Unreadable(`PR ${key} list missing`);
    return rows.map((row) => {
      const value = isMap(row) ? row[key] : undefined;
      if (typeof value !== "string")
        throw new Unreadable(`PR ${key} entry is not a string`);
      return value;
    });
  };
  const view = parseJson(
    await run([
      "pr",
      "view",
      url,
      "--json",
      "headRefOid,baseRefOid,state,mergeStateStatus,labels,changedFiles",
    ]),
    "PR view",
  );
  const labels = named(view.labels, "name");
  if (
    !isCommit(view.headRefOid) ||
    !isCommit(view.baseRefOid) ||
    typeof view.state !== "string" ||
    typeof view.mergeStateStatus !== "string" ||
    typeof view.changedFiles !== "number" ||
    !Number.isInteger(view.changedFiles)
  )
    throw new Unreadable("PR view is missing facts");
  if (view.headRefOid.toLowerCase() !== head)
    throw new HeadMoved(`head is now ${view.headRefOid}`);
  if (view.state !== "OPEN" || view.mergeStateStatus !== "CLEAN")
    reasons.push(
      `merge state is ${view.state}/${view.mergeStateStatus}, not OPEN/CLEAN`,
    );
  // The files API names both sides of a rename; `gh pr view --json files` lists only the new path.
  const changed = (
    await run([
      "api",
      `repos/${owner}/${repo}/pulls/${pr}/files?per_page=100`,
      "--paginate",
      "--hostname",
      host,
      "--jq",
      ".[] | {f: .filename, p: .previous_filename} | @json",
    ])
  )
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => parseJson(line, "PR file"));
  const paths: string[] = [];
  for (const file of changed) {
    if (typeof file.f !== "string" || !file.f)
      throw new Unreadable("A changed file has no name");
    paths.push(file.f);
    if (typeof file.p === "string" && file.p) paths.push(file.p);
    else if (file.p !== null && file.p !== undefined)
      throw new Unreadable("A changed file has a malformed previous name");
  }
  if (changed.length !== view.changedFiles)
    throw new Unreadable(
      `PR lists ${view.changedFiles} changed files but the files API returned ${changed.length}`,
    );
  const ancestry = (
    await run([
      "api",
      `repos/${owner}/${repo}/compare/${view.baseRefOid}...${head}`,
      "--hostname",
      host,
      "--jq",
      ".status",
    ])
  ).trim();
  if (ancestry !== "ahead" && ancestry !== "identical")
    reasons.push(
      `branch does not contain the current base branch tip (compare status: ${ancestry || "unknown"})`,
    );
  const graph = parseJson(
    await run([
      "api",
      "graphql",
      "--hostname",
      host,
      "-F",
      `owner=${owner}`,
      "-F",
      `repo=${repo}`,
      "-F",
      `n=${pr}`,
      "-F",
      `head=${head}`,
      "-f",
      `query=${MERGE_QUERY}`,
    ]),
    "GraphQL answer",
  );
  const data = graph.errors === undefined ? graph.data : null;
  const repository = (data as { repository?: unknown } | null)?.repository as
    | {
        object?: {
          statusCheckRollup?: {
            contexts?: { pageInfo?: unknown; nodes?: unknown };
          } | null;
        } | null;
        pullRequest?: {
          reviewThreads?: { pageInfo?: unknown; nodes?: unknown };
        };
      }
    | undefined;
  const contexts = repository?.object?.statusCheckRollup?.contexts;
  const threads = repository?.pullRequest?.reviewThreads;
  const more = (info: unknown): boolean =>
    !isMap(info) || info.hasNextPage !== false;
  if (
    !repository?.object ||
    !threads ||
    !Array.isArray(threads.nodes) ||
    more(threads.pageInfo) ||
    (contexts !== undefined &&
      (!Array.isArray(contexts.nodes) || more(contexts.pageInfo)))
  )
    throw new Unreadable(
      "GitHub checks or review threads are missing or have more than one page",
    );
  // Required checks follow the same rule as check.gate: GitHub's required flag, or a named list.
  const wanted = settings?.requiredChecks ?? "github-required";
  const seen = new Set<string>();
  let required = 0;
  for (const node of listOf(contexts?.nodes)) {
    if (!isMap(node)) throw new Unreadable("A check entry is not an object");
    if (typeof node.isRequired !== "boolean")
      throw new Unreadable("A check does not say whether it is required");
    const isRun = node.__typename === "CheckRun";
    const name = isRun ? node.name : node.context;
    const shown =
      isRun && node.status === "COMPLETED"
        ? node.conclusion
        : (node.state ?? node.status);
    if (typeof name !== "string" || typeof shown !== "string")
      throw new Unreadable("A check has no name or state");
    seen.add(name);
    if (
      wanted === "github-required" ? !node.isRequired : !wanted.includes(name)
    )
      continue;
    required++;
    if (shown !== "SUCCESS")
      reasons.push(`required check ${name} is ${shown}, not SUCCESS`);
  }
  if (wanted !== "github-required")
    for (const name of wanted)
      if (!seen.has(name)) reasons.push(`required check ${name} is absent`);
  if (!required) reasons.push("no required checks were found on the head");
  let open = 0;
  for (const node of listOf(threads.nodes)) {
    if (!isMap(node) || typeof node.isResolved !== "boolean")
      throw new Unreadable("A review thread entry is not readable");
    if (!node.isResolved) open++;
  }
  if (open) reasons.push(`${open} unresolved review thread(s)`);
  // An omitted list means the Codex connector; an empty list is never a way to skip the review.
  const reviewers = settings?.headReviewers ?? [CODEX_REVIEWER];
  if (!reviewers.length)
    throw new Unreadable(
      "No head reviewers are configured; an empty list does not skip the head review",
    );
  for (const login of reviewers) {
    if (!REVIEWER.test(login))
      throw new Unreadable(`reviewer login ${login} is not a valid login`);
    // GitHub logins are case-insensitive.
    const lines = (
      await run([
        "api",
        `repos/${owner}/${repo}/issues/${pr}/comments`,
        "--paginate",
        "--hostname",
        host,
        "--jq",
        `.[] | select((.user.login | ascii_downcase) == "${login.toLowerCase()}") | .body | split("\\n")[] | select(contains("codex-review-state:v1"))`,
      ])
    )
      .split("\n")
      .flatMap((line) => {
        const text = /codex-review-state:v1 (\{.*\})/.exec(line)?.[1];
        return text === undefined ? [] : [text];
      });
    // Only state lines that name this head count; two different results for it conflict.
    const mine: { done: boolean; clean: boolean }[] = [];
    for (const text of lines) {
      try {
        const value: unknown = JSON.parse(text);
        const review =
          isMap(value) && isMap(value.code_review)
            ? value.code_review
            : undefined;
        if (
          typeof review?.commit_sha === "string" &&
          review.commit_sha.toLowerCase() === head
        )
          mine.push({
            done: review.status === "completed",
            // A clean review says false; true, null or a missing field is not clean.
            clean: review.has_unresolved_findings === false,
          });
      } catch {
        // A line that is not JSON names no head.
      }
    }
    const first = mine[0];
    if (!first || !first.done) reasons.push(`head review missing: ${login}`);
    else if (
      mine.some((row) => row.done !== first.done || row.clean !== first.clean)
    )
      reasons.push(`head review conflicts: ${login}`);
    else if (!first.clean)
      reasons.push(`head review has unresolved findings: ${login}`);
  }
  // The fresh read: the head must not have moved, and a label added since the first read counts.
  const after = parseJson(
    await run(["pr", "view", url, "--json", "headRefOid,labels"]),
    "PR head",
  );
  if (
    typeof after.headRefOid !== "string" ||
    after.headRefOid.toLowerCase() !== head
  )
    throw new HeadMoved(`head is now ${String(after.headRefOid)}`);
  return {
    reasons,
    labels: [...new Set([...labels, ...named(after.labels, "name")])],
    paths,
  };
}
async function mergeNext(
  call: HandlerCall<TailInput>,
  at: {
    issue: string;
    id: string;
    pr: number;
    linked: number;
    pull: TailPull;
    state: LeaseStateClient;
    files: FilesService;
  },
): Promise<TailAction> {
  const { input, services, config } = call;
  const { issue, id, pr, pull, state, files } = at;
  const settings = (config as WorkConfig | undefined)?.lanes?.autopilot?.merge;
  const head = pull.headRefOid.toLowerCase();
  const action = (
    kind: TailAction["kind"],
    why: string,
    expect: string,
    extra: Partial<TailAction> = {},
  ): TailAction => ({
    lane: issue,
    step: "merge",
    n: 0,
    kind,
    why,
    expect,
    budget: { actions: 0, records: 0 },
    ...extra,
  });
  const pause = (why: string, ask: string, raw: unknown): TailAction => {
    const quoted = rawText(raw);
    emit(state, id, "pause", { why, raw: quoted });
    return action("pause", why, "an owner reply; Forge guesses nothing", {
      ask,
      raw: quoted,
    });
  };
  const moved = (detail: string): TailAction =>
    pause(
      `HEAD_MOVED: ${detail}`,
      "The PR head moved while Forge checked it. Review the new head, record a merge-gate verdict for it, then run lane next again.",
      { checked: head, detail },
    );
  // The PR and its branch must belong to this lane before anything else is read.
  const lane = findLane(laneRegistry(files).lanes, id);
  if (!lane)
    return pause(
      `No recorded lane for ${issue}`,
      "This lane has no registry entry, so Forge cannot tell this PR belongs to it. Tell me what to do.",
      { issue },
    );
  if (lane.branch !== pull.headRefName)
    return pause(...branchMismatch(pr, pull, lane));
  if (at.linked !== 0 && at.linked !== pr)
    return pause(
      `${issue} delivers PR #${at.linked} but PR #${pr} was asked about`,
      "The PR does not match the lane's delivers link. Tell me which PR this lane lands.",
      { linked: at.linked, asked: pr },
    );
  if (input.head !== undefined && input.head.toLowerCase() !== head)
    return moved(`pinned ${input.head} but the PR head is ${head}`);
  let facts: Awaited<ReturnType<typeof readMergeFacts>>;
  try {
    facts = await readMergeFacts(
      call,
      services as {
        process?: ProcessService;
        environment?: EnvironmentService;
      },
      files.root,
      pr,
      pull.url,
      head,
      settings,
    );
  } catch (error) {
    if (error instanceof HeadMoved) return moved(error.message);
    if (error instanceof ForeignRepo)
      return pause(
        error.message,
        "This PR is in another repository or host. Cross-repo merges are never automatic: merge it yourself or tell me what to do.",
        { url: pull.url },
      );
    if (!(error instanceof Unreadable)) throw error;
    return pause(
      `Forge could not read the merge facts for PR #${pr}`,
      "Check the PR by hand and tell me what to do.",
      error.message,
    );
  }
  // Pauses that need a person come before waits that only need time.
  const labels = (settings?.securityLabels ?? ["security"]).map((name) =>
    name.toLowerCase(),
  );
  const configured = settings?.securityPaths;
  const folders = (configured ?? DEFAULT_SECURITY_PATHS)
    .map(securityForm)
    .filter(Boolean);
  const label = facts.labels.find((name) =>
    labels.includes(name.toLowerCase()),
  );
  const path = facts.paths.find((file) => {
    const form = securityForm(file);
    return (
      folders.some((entry) => form === entry || form.startsWith(`${entry}/`)) ||
      (configured === undefined &&
        MANIFEST_FILE.test(form.slice(form.lastIndexOf("/") + 1)))
    );
  });
  if (label !== undefined || path !== undefined)
    return pause(
      `PR #${pr} is security tier (${label !== undefined ? `label ${label}` : `path ${path}`})`,
      "A security PR is merged by the owner. Review it and merge it yourself, or tell me to go ahead.",
      { label: label ?? null, path: path ?? null },
    );
  const row = state.get(MERGE_KEY(id))?.value;
  if (row !== undefined) {
    if (!validVerdict(row))
      return pause(
        "The stored merge-gate verdict is malformed",
        "Record the verdict again for the current head.",
        row,
      );
    if (row.head.toLowerCase() !== head)
      return pause(
        `The merge-gate verdict is for ${row.head}, not the current head ${head}`,
        "Run the merge-gate review on the current head and record its verdict.",
        row,
      );
    if (row.verdict !== "MERGE")
      return pause(
        `The merge-gate verdict for head ${head} is ${row.verdict}`,
        "The reviewer asked for fixes. Fix them and record a new verdict, or tell me what to do.",
        row,
      );
  }
  if (facts.reasons.length)
    return action(
      "wait",
      `The merge gate refuses PR #${pr}: ${facts.reasons.join("; ")}`,
      `every merge condition true on head ${head}`,
    );
  if (row === undefined)
    return action(
      "wait",
      `No merge-gate verdict is recorded for head ${head}`,
      `a verdict from the merge-gate reviewer, recorded with: forge lane record --input '${recordJson({ id: issue, mergeGate: { head, verdict: "<MERGE|FIX>", reviewer: "<who>" } })}'. Record only the verdict the merge-gate reviewer gave; never your own.`,
    );
  // lane.record cannot tell which session records a verdict, so a verdict is not yet trustworthy.
  if (settings?.enabled !== true)
    return pause(
      `Every merge condition holds on head ${head}, but the merge action is switched off`,
      "Merge PR #" +
        pr +
        " by hand, or set blocks.work.config.lanes.autopilot.merge.enabled to true once a trusted verdict channel exists.",
      { enabled: settings?.enabled ?? false },
    );
  emit(state, id, "merge-action", { pr, head });
  return action(
    "forge",
    `Every merge condition holds on head ${head} and a MERGE verdict is recorded for it. Run this: it runs the full gate again, squash merges with --match-head-commit ${head} and reads the result back. Never run raw gh pr merge.`,
    `outcome MERGED for head ${head}; any other outcome stops the lane`,
    { argv: ["forge", "pr", "merge", String(pr), "--head", head] },
  );
}
/*
 * Lane autopilot guardrails (forge-885 S2). Every limit is config with a default. `lane.next`
 * checks the switch, the stop flag and the lane's budgets before it reads anything, and a lane
 * it cannot decide pauses. The global state lives at `autopilot:global`.
 */
type Channel = { harness: string; thread: string };
type GlobalState = {
  stopAll?: string;
  frozen?: string;
  stopped: Record<string, string>;
  resumed?: { at: string; scope: string; quote?: string };
  owner?: {
    channel: Channel;
    /** The last message number sent; it only grows, even if the channel changes. */
    seq?: number;
    sentAt?: string;
    batch?: { seq: number; items: string[]; replied?: true };
    clarify?: string;
    /** The clarifying question is the all-or-nothing one for a resume after stop-all. */
    allOrNothing?: true;
  };
};
const GLOBAL = "autopilot:global";
const DEFAULT_LIMITS = {
  calls: 20,
  reviewRounds: 2,
  ciFixRounds: 3,
  activeHours: 8,
  minFreeMemoryMb: 2048,
  maxCpuPercent: 85,
  lanes: 3,
};
function limitsOf(config: unknown) {
  const lanes = (config as WorkConfig | undefined)?.lanes;
  const settings = lanes?.autopilot;
  return {
    enabled: settings?.enabled !== false,
    calls: settings?.budgets?.calls ?? DEFAULT_LIMITS.calls,
    reviewRounds:
      settings?.budgets?.reviewRounds ?? DEFAULT_LIMITS.reviewRounds,
    ciFixRounds: settings?.budgets?.ciFixRounds ?? DEFAULT_LIMITS.ciFixRounds,
    activeHours: settings?.budgets?.activeHours ?? DEFAULT_LIMITS.activeHours,
    minFreeMemoryMb:
      settings?.load?.minFreeMemoryMb ?? DEFAULT_LIMITS.minFreeMemoryMb,
    maxCpuPercent:
      settings?.load?.maxCpuPercent ?? DEFAULT_LIMITS.maxCpuPercent,
    lanes: lanes?.max ?? DEFAULT_LIMITS.lanes,
  };
}
type Limits = ReturnType<typeof limitsOf>;
/** A stored autopilot record that is present but unreadable. Only an absent record gets defaults. */
class StateProblem extends Error {
  readonly global: boolean;
  constructor(what: string, global = false) {
    super(`Stored autopilot state is malformed: ${what}`);
    this.global = global;
  }
}
const isTime = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value));
const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;
const isMap = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
function readGlobal(state: LeaseStateClient): {
  value: GlobalState;
  revision: number;
} {
  const record = state.get(GLOBAL);
  return { value: globalValue(record), revision: record?.revision ?? 0 };
}
function globalValue(record: StateRecord | undefined): GlobalState {
  if (!record) return { stopped: {} };
  const value = record.value as Record<string, unknown> | null;
  if (!isMap(value))
    throw new StateProblem("autopilot:global is not an object", true);
  const { stopAll, stopped, resumed, frozen } = value;
  if (stopAll !== undefined && !isTime(stopAll))
    throw new StateProblem("autopilot:global stopAll is not a time", true);
  if (frozen !== undefined && !isTime(frozen))
    throw new StateProblem("autopilot:global frozen is not a time", true);
  if (!isMap(stopped) || !Object.values(stopped).every(isTime))
    throw new StateProblem(
      "autopilot:global stopped is missing or not a map of times",
      true,
    );
  if (resumed !== undefined && !isMap(resumed))
    throw new StateProblem("autopilot:global resumed is not an object", true);
  if (value.owner !== undefined && !validOwner(value.owner))
    throw new StateProblem("autopilot:global owner is malformed", true);
  return value as unknown as GlobalState;
}
/** A sample counts only when both numbers are finite and in range. */
function validLoad(load: unknown): load is Load {
  const sample = load as Partial<Load> | null | undefined;
  return (
    typeof sample?.freeMemoryMb === "number" &&
    Number.isFinite(sample.freeMemoryMb) &&
    sample.freeMemoryMb >= 0 &&
    typeof sample.cpuBusyPercent === "number" &&
    Number.isFinite(sample.cpuBusyPercent) &&
    sample.cpuBusyPercent >= 0 &&
    sample.cpuBusyPercent <= 100
  );
}
/**
 * Whether a new lane may start, from the running count and a load sample. Pure, so tests inject
 * the numbers. An unmeasured load holds the start: unknown means no.
 */
function startDecision(
  running: number,
  limits: Limits,
  load: Load | undefined,
): { start: true } | { start: false; reason: string } {
  if (running >= limits.lanes)
    return {
      start: false,
      reason: `lane cap ${limits.lanes} reached (${running} running)`,
    };
  if (!validLoad(load))
    return { start: false, reason: "machine load cannot be measured" };
  if (load.freeMemoryMb < limits.minFreeMemoryMb)
    return {
      start: false,
      reason: `free memory ${load.freeMemoryMb} MB is under ${limits.minFreeMemoryMb} MB`,
    };
  if (load.cpuBusyPercent > limits.maxCpuPercent)
    return {
      start: false,
      reason: `CPU ${load.cpuBusyPercent}% is over ${limits.maxCpuPercent}%`,
    };
  return { start: true };
}
function clockOf(state: LeaseStateClient, id: string): number | undefined {
  const record = state.get(clockKey(id));
  if (!record) return undefined;
  const at = (record.value as { startedAt?: unknown } | null)?.startedAt;
  if (!isTime(at))
    throw new StateProblem(`${clockKey(id)} has no valid startedAt`);
  return Date.parse(at);
}
/** What a lane has used. Review and CI rounds count from the journal once a loop writes them. */
function usageOf(
  state: LeaseStateClient,
  ids: Ids,
  id: string,
  limits: Limits,
) {
  const journal = state.get(journalKey(id))?.value as
    (Journal & { rounds?: { review?: unknown; ci?: unknown } }) | undefined;
  if (
    journal !== undefined &&
    (!isMap(journal) ||
      typeof journal.step !== "string" ||
      !isCount(journal.pr) ||
      !isMap(journal.counters) ||
      !isCount(journal.counters.actions) ||
      !isCount(journal.counters.records))
  )
    throw new StateProblem(`${journalKey(id)} is missing required fields`);
  const rounds = journal?.rounds;
  if (
    rounds !== undefined &&
    (!isMap(rounds) ||
      (rounds.review !== undefined && !isCount(rounds.review)) ||
      (rounds.ci !== undefined && !isCount(rounds.ci)))
  )
    throw new StateProblem(`${journalKey(id)} rounds are not counts`);
  const clock = clockOf(state, id);
  const activeMs = clock === undefined ? 0 : Math.max(0, state.now() - clock);
  return {
    journal,
    calls: {
      used: callBudget(state, ids, ids.shown(id)).used,
      limit: limits.calls,
    },
    // Compared in milliseconds against the exact limit; hours are rounded only for display.
    activeMs,
    activeHours: {
      used: Math.round((activeMs / 3600_000) * 100) / 100,
      limit: limits.activeHours,
    },
    rounds: {
      review: {
        used: (rounds?.review as number | undefined) ?? 0,
        limit: limits.reviewRounds,
      },
      ci: {
        used: (rounds?.ci as number | undefined) ?? 0,
        limit: limits.ciFixRounds,
      },
    },
  };
}
function guardPause(
  lane: string,
  why: string,
  ask: string,
  raw: unknown,
): TailAction {
  return {
    lane,
    step: "guard",
    n: 0,
    kind: "pause",
    why,
    expect: "an owner reply; Forge guesses nothing",
    budget: { actions: 0, records: 0 },
    ask,
    raw: rawText(raw),
  };
}
async function guardedNext(
  call: HandlerCall<NextInput>,
  id: string,
): Promise<TailAction> {
  const { input, services, config } = call;
  const { state, ids } = bind(services, config),
    shown = ids.shown(id),
    limits = limitsOf(config);
  if (!limits.enabled) {
    const off = guardPause(
      shown,
      "Lane autopilot is switched off in config",
      "Set blocks.work.config.lanes.autopilot.enabled to true to run lanes again.",
      { enabled: false },
    );
    pauseMeta.set(off, { urgent: "kill-switch" });
    return off;
  }
  const unreadable = (error: unknown): TailAction => {
    if (!(error instanceof StateProblem)) throw error;
    return guardPause(
      shown,
      error.message,
      "Forge cannot trust this stored state, so the lane stays paused. Repair or remove the record, then run lane next again.",
      error.message,
    );
  };
  let flags: GlobalState;
  try {
    flags = readGlobal(state).value;
  } catch (error) {
    return unreadable(error);
  }
  const stoppedAt = flags.stopAll ?? flags.stopped[id];
  if (stoppedAt !== undefined) {
    const stopped = guardPause(
      shown,
      `Lanes were stopped at ${stoppedAt}`,
      "Resume with forge lane resume once you approve. Forge returns only pause until then.",
      { stopped: stoppedAt },
    );
    pauseMeta.set(stopped, {
      urgent: "kill-switch",
      gated: {
        op: "lane.resume",
        input: flags.stopAll !== undefined ? { all: true } : { id: shown },
      },
    });
    return stopped;
  }
  let used: ReturnType<typeof usageOf>;
  try {
    // An id that was never allocated must not leave a clock behind.
    get(state, id, shown);
    if (clockOf(state, id) === undefined)
      persist(state, clockKey(id), { startedAt: stamp(state) }, 0);
    used = usageOf(state, ids, id, limits);
  } catch (error) {
    return unreadable(error);
  }
  const spent: [string, Usage, boolean][] = [
    ["calls", used.calls, used.calls.used >= used.calls.limit],
    [
      "active hours",
      used.activeHours,
      used.activeMs >= used.activeHours.limit * 3600_000,
    ],
    [
      "review rounds",
      used.rounds.review,
      used.rounds.review.used >= used.rounds.review.limit,
    ],
    [
      "CI fix rounds",
      used.rounds.ci,
      used.rounds.ci.used >= used.rounds.ci.limit,
    ],
  ];
  for (const [name, usage, over] of spent)
    if (over)
      return guardPause(
        shown,
        `${shown} used up its ${name} budget`,
        `${quoteDisplayText(shown)} has used its ${name} budget (limit ${usage.limit}, used ${usage.used}). Raise blocks.work.config.lanes.autopilot.budgets or stop the lane; Forge waits for your reply.`,
        { budget: name, ...usage },
      );
  return await tailNext({ ...call, input: { ...input, id: shown } });
}
/** The step and PR a lane recorded before any post-merge journal exists. */
function beforeMerge(
  state: LeaseStateClient,
  id: string,
): { step?: string; pr?: number } {
  const step = recoveryOf(state, id)?.step;
  const pr = pullNumber(deliveryLinks(state, id).at(-1)?.url);
  return { ...(step ? { step } : {}), ...(pr ? { pr } : {}) };
}
/**
 * Every lane that still needs attention: the registered lanes, plus any lane whose autopilot
 * journal is not at done. Lane close removes a lane from the registry before the tail ends.
 * A journal that cannot be read is listed too, so its pause shows.
 */
function activeLanes(state: LeaseStateClient, files: FilesService): string[] {
  const found = laneRegistry(files)
    .lanes.filter((lane) => lane.attempt === undefined)
    .map(laneIdentity);
  for (const row of state.list("autopilot:")) {
    const id = row.key.slice("autopilot:".length);
    if (!/^work-\d+$/.test(id) || found.includes(id)) continue;
    const value = row.value as { step?: unknown } | null;
    if (!isMap(value) || value.step !== "done") found.push(id);
  }
  return found;
}
/*
 * Lane autopilot, owner channel (forge-885 S3). Every pause becomes one queued ask per lane. One
 * session, the owner channel, gets the asks as a single numbered message at most every 30 minutes
 * (a kill-switch trip goes at once). The owner's reply is recorded verbatim and mapped to a label
 * per item; anything else keeps every lane paused. Silence never applies a default.
 */
const OWNER_WINDOW_MS = 30 * 60_000;
type AskOption = {
  label: string;
  text: string;
  hold?: true;
  approve?: true;
};
type Gate = {
  op: string;
  input: Record<string, unknown>;
  request?: string;
};
type Approval = { request: string; quote: string; source: ReplySource };
type Ask = {
  lane: string;
  issue: string;
  title: string;
  reason: string;
  options: AskOption[];
  default: string;
  urgent?: string;
  gated?: Gate;
  queuedAt: string;
  status: "queued" | "sent" | "answered" | "held" | "done";
  batch?: number;
  n?: number;
  answer?: {
    label: string;
    quote: string;
    source: ReplySource;
    at: string;
    approval?: Approval;
  };
};
const GENERIC: AskOption[] = [
  { label: "A", text: "carry on, I dealt with the cause or accept it" },
  { label: "B", text: "park the lane and file what is left" },
  { label: "C", text: "I will look myself, keep it paused", hold: true },
];
const RESUME: AskOption[] = [
  { label: "A", text: "resume it (your reply is the approval)", approve: true },
  { label: "B", text: "keep it stopped", hold: true },
];
function displayOption(ask: Ask, option: AskOption): string {
  const fixed = (ask.gated ? RESUME : GENERIC).find(
    ({ label, text }) => label === option.label && text === option.text,
  );
  return fixed?.text ?? quoteDisplayText(option.text);
}
/** Facts a pause carries that its action shape cannot: urgency and the gated step it waits on. */
const pauseMeta = new WeakMap<TailAction, { urgent?: string; gated?: Gate }>();
const nonEmpty = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;
const isChannel = (value: unknown): value is Channel =>
  isMap(value) && nonEmpty(value.harness) && nonEmpty(value.thread);
function validOwner(value: unknown): boolean {
  if (!isMap(value) || !isChannel(value.channel)) return false;
  const { sentAt, batch, clarify } = value;
  return (
    (value.seq === undefined || isCount(value.seq)) &&
    (sentAt === undefined || isTime(sentAt)) &&
    (clarify === undefined || typeof clarify === "string") &&
    (value.allOrNothing === undefined || value.allOrNothing === true) &&
    (batch === undefined ||
      (isMap(batch) &&
        isCount(batch.seq) &&
        Array.isArray(batch.items) &&
        batch.items.every(nonEmpty) &&
        (batch.replied === undefined || batch.replied === true)))
  );
}
function validAsk(value: unknown): value is Ask {
  if (!isMap(value)) return false;
  const { gated, answer } = value;
  const options = Array.isArray(value.options)
    ? (value.options as Record<string, unknown>[])
    : undefined;
  return (
    nonEmpty(value.lane) &&
    nonEmpty(value.issue) &&
    typeof value.title === "string" &&
    nonEmpty(value.reason) &&
    isTime(value.queuedAt) &&
    ["queued", "sent", "answered", "held", "done"].includes(
      value.status as string,
    ) &&
    options !== undefined &&
    options.length >= 2 &&
    options.every(
      (option) =>
        isMap(option) &&
        /^[A-Z]$/.test(option.label as string) &&
        nonEmpty(option.text),
    ) &&
    options.some((option) => option.label === value.default) &&
    (gated === undefined ||
      (isMap(gated) &&
        nonEmpty(gated.op) &&
        isMap(gated.input) &&
        (gated.request === undefined || nonEmpty(gated.request)))) &&
    (answer === undefined || isMap(answer)) &&
    (value.batch === undefined || isCount(value.batch)) &&
    (value.n === undefined || isCount(value.n))
  );
}
type AskRow = { value: Ask; revision: number };
function readAsk(state: LeaseStateClient, id: string): AskRow | undefined {
  const record = state.get(ASK(id));
  if (!record) return undefined;
  if (!validAsk(record.value))
    throw new StateProblem(`${ASK(id)} is not a valid ask`);
  return { value: record.value, revision: record.revision };
}
function conflictingAsk(
  state: LeaseStateClient,
  id: string,
): AskRow | undefined {
  try {
    return readAsk(state, id);
  } catch (error) {
    if (!(error instanceof StateProblem)) throw error;
    return fail("INPUT_CONFLICT", error.message);
  }
}
function saveAsk(state: LeaseStateClient, ask: Ask, revision: number): AskRow {
  const written = persist(state, ASK(ask.lane), ask, revision);
  return { value: ask, revision: written.revision };
}
/** Held or answered: the owner has spoken about this reason, so it is not asked again. */
const settledAsk = (ask: Ask): boolean =>
  ask.status === "held" || ask.status === "answered";
const heldAsk = (ask: Ask | undefined): boolean => ask?.status === "held";
const openAsk = (ask: Ask | undefined): boolean =>
  ask?.status === "queued" || ask?.status === "sent";
/**
 * Who is calling, in the same terms as src/assembly/identity.ts (a block cannot import it). A
 * session with no identity cannot be the owner channel and gets plain pauses as before.
 */
function channelOf(services: unknown): Channel | undefined {
  let env: Readonly<Record<string, string>> = {};
  try {
    env =
      (
        services as { environment?: Partial<EnvironmentService> }
      ).environment?.select?.([
        "FORGE_SESSION",
        "FORGE_HARNESS",
        "CODEX_SESSION_ID",
        "CODEX_THREAD_ID",
        "CLAUDE_CODE_SESSION_ID",
      ]) ?? {};
  } catch {
    return undefined;
  }
  const value = (name: string) => env[name]?.trim() || undefined;
  const codex = value("CODEX_SESSION_ID") ?? value("CODEX_THREAD_ID");
  const claude = value("CLAUDE_CODE_SESSION_ID");
  const natives: [string, string][] = [];
  if (codex) natives.push(["codex", codex]);
  if (claude) natives.push(["claude-code", claude]);
  const thread =
    value("FORGE_SESSION") ??
    (natives.length
      ? natives
          .map(([name, id]) => `${name}:${encodeURIComponent(id)}`)
          .join("+")
      : undefined);
  const harness =
    value("FORGE_HARNESS") ??
    (natives.length > 1
      ? "codex+claude-code"
      : (natives[0]?.[0] ?? "local-cli"));
  return thread === undefined ? undefined : { harness, thread };
}
/** The pause's own ask text is dropped: the owner hears only the composed message. */
function quiet(action: TailAction): TailAction {
  const { ask: _ask, ...rest } = action;
  return rest;
}
/** The owner already decided this pause: no ask text, no message, nothing written, until the lane changes. */
function settledAction(action: TailAction, ask: Ask): TailAction {
  const label = ask.answer?.label;
  const chosen = ask.options.find((option) => option.label === label);
  return {
    ...quiet(action),
    step: "owner",
    kind: "pause",
    why: `${quoteDisplayText(action.why)}. The owner already answered${ask.answer ? ` ${chosen?.label ?? quoteDisplayText(String(label))}` : ""}, so this is not asked again until the lane's state changes.`,
    expect:
      "nothing; the owner decided, so do not ask or message them about this again",
  };
}
const sameChannel = (a: Channel, b: Channel): boolean =>
  a.harness === b.harness && a.thread === b.thread;
const clip = (value: string, max = 200): string =>
  value.length > max ? `${value.slice(0, max)}...` : value;
/** Merges and closes since the last message ride along as one line, never a message of their own. */
function digestLine(
  state: LeaseStateClient,
  ids: Ids,
  since: string | undefined,
): string {
  const done = state
    .list("autopilot-event:")
    .map(
      (row) =>
        row.value as {
          id?: string;
          type?: string;
          at?: string;
          detail?: { pr?: unknown };
        },
    )
    .filter(
      (event) =>
        event.type === "done" &&
        nonEmpty(event.id) &&
        isTime(event.at) &&
        (since === undefined || Date.parse(event.at) > Date.parse(since)),
    )
    .map((event) => {
      const pr = event.detail?.pr;
      const shown =
        pr == null
          ? "?"
          : typeof pr === "number"
            ? pr
            : quoteDisplayText(
                typeof pr === "string" ? pr : JSON.stringify(pr),
              );
      return `${displayIssueId(ids.shown(event.id!))} (#${shown})`;
    });
  if (!done.length) return "";
  const shown = done.slice(0, 5).join(", ");
  return `Merged and closed since my last message: ${shown}${done.length > 5 ? ` and ${done.length - 5} more` : ""}.`;
}
function composeMessage(
  seq: number,
  items: Ask[],
  digest: string,
  clarify: string | undefined,
  allOrNothing = false,
): string {
  const lines = [
    clarify === undefined
      ? `Message #${seq}. Lanes need you (${items.length}):`
      : allOrNothing
        ? `Message #${seq}. Resuming after a stop of every lane is all or nothing, so I resumed nothing for ${quoteDisplayText(clip(clarify, 80))}. Answer A for every lane to resume them all, or B for every lane to keep them stopped:`
        : `Message #${seq}. I could not tell which option you chose for each item in ${quoteDisplayText(clip(clarify, 80))}. Answer once per item:`,
  ];
  items.forEach((ask, index) =>
    lines.push(
      `${index + 1}. ${displayIssueId(ask.issue)} ${quoteDisplayText(clip(ask.title, 80))}: ${quoteDisplayText(clip(ask.reason, 240).replace(/[. ]+$/, ""))}. ${ask.options.map((option) => `${option.label}) ${displayOption(ask, option)}`).join(", ")}. Default ${ask.default}.`,
    ),
  );
  lines.push(
    `Reply with this message's number, like "#${seq} 1A 2B", or "#${seq} ok" to take every default. A reply to an older message is refused. If you do not reply, every lane stays paused.`,
  );
  if (digest) lines.push(digest);
  return lines.join("\n");
}
/**
 * One label per item, or nothing. "ok" and "defaults" take every default. Any other text, a missing
 * item, a repeated item or a label the item does not offer maps to nothing.
 */
function mapReply(reply: string, items: Ask[]): string[] | undefined {
  const said = reply.trim();
  if (/^(?:ok|okay|defaults?)[\s.!]*$/i.test(said))
    return items.map((ask) => ask.default);
  const labels: (string | undefined)[] = items.map(() => undefined);
  const tokens = said
    .replace(/(\d)\s+([A-Za-z])(?![A-Za-z0-9])/g, "$1$2")
    .split(/[\s,;]+/)
    .filter((token) => token && !/^(?:and|&)$/i.test(token));
  if (!tokens.length) return undefined;
  for (const token of tokens) {
    const match = /^(\d{1,3})[.:)-]?([A-Za-z])$/.exec(token);
    const at = match ? Number(match[1]) - 1 : -1;
    if (!match || at < 0 || at >= items.length || labels[at] !== undefined)
      return undefined;
    const label = match[2]!.toUpperCase();
    if (!items[at]!.options.some((option) => option.label === label))
      return undefined;
    labels[at] = label;
  }
  const chosen: string[] = [];
  for (const label of labels) {
    if (label === undefined) return undefined;
    chosen.push(label);
  }
  return chosen;
}
const LEADING_NUMBER = /^#(\d{1,9})(?!\w)/;
/** The message a reply answers: a leading "#<n>" token, or source.message "#<n>"; any other "#<n>" is plain text. */
function messageNumber(quote: string, source: ReplySource): number | undefined {
  const found: number[] = [];
  const leading = LEADING_NUMBER.exec(quote);
  if (leading) found.push(Number(leading[1]));
  const named = /^#(\d{1,9})$/.exec(source.message?.trim() ?? "");
  if (named) found.push(Number(named[1]));
  return found.length > 0 && found.every((number) => number === found[0])
    ? found[0]
    : undefined;
}
function holdOwned(
  actions: TailAction[],
  ids: Ids,
  current: Map<string, Ask>,
  unsettled: (action: TailAction) => TailAction,
): TailAction[] {
  return actions.map((action): TailAction => {
    const ask = current.get(ids.stored(action.lane));
    return ask === undefined
      ? action
      : settledAsk(ask)
        ? settledAction(action, ask)
        : unsettled(action);
  });
}
/**
 * Turns the pauses a `lane.next` call found into owner asks and decides what each lane's caller
 * gets: the composed message, a wait, or a hand-off to the owner channel. A session with no
 * identity, or an unreadable record, keeps the plain pause actions.
 */
function ownerRoute(
  call: HandlerCall<NextInput>,
  actions: TailAction[],
): TailAction[] {
  const { services, config } = call;
  const { state, ids } = bind(services, config),
    channel = channelOf(services);
  const direct = () =>
    actions.map((action) =>
      action.kind === "pause"
        ? { ...action, why: quoteDisplayText(action.why) }
        : action,
    );
  if (channel === undefined) return direct();
  try {
    const now = state.now(),
      at = new Date(now).toISOString();
    let global = readGlobal(state);
    const saveGlobal = () => {
      global = {
        value: global.value,
        revision: persist(state, GLOBAL, global.value, global.revision)
          .revision,
      };
    };
    const current = new Map<string, Ask>();
    for (const action of actions) {
      const id = ids.stored(action.lane);
      const row = readAsk(state, id);
      if (action.kind !== "pause") {
        // The lane moved on, so a hold the owner chose for its old pause no longer applies.
        if (row && (openAsk(row.value) || heldAsk(row.value)))
          saveAsk(state, { ...row.value, status: "done" }, row.revision);
        continue;
      }
      if (
        row?.value.reason === action.why &&
        (openAsk(row.value) || settledAsk(row.value))
      ) {
        current.set(id, row.value);
        continue;
      }
      const meta = pauseMeta.get(action);
      const ask: Ask = {
        lane: id,
        issue: action.lane,
        title: stored(get(state, id, action.lane)).title,
        reason: action.why,
        options: meta?.gated ? RESUME : GENERIC,
        default: meta?.gated ? "B" : "C",
        ...(meta?.urgent ? { urgent: meta.urgent } : {}),
        ...(meta?.gated ? { gated: meta.gated } : {}),
        queuedAt: at,
        status: "queued",
      };
      saveAsk(state, ask, row?.revision ?? 0);
      current.set(id, ask);
    }
    if (!current.size) return actions;
    const owner = global.value.owner;
    // Nobody claims the channel by asking first: it is set only with the owner's approval.
    if (owner === undefined)
      return holdOwned(actions, ids, current, (action) => ({
        ...action,
        why: `${quoteDisplayText(action.why)}. The owner channel is not set, so this ask stays queued.`,
        ask: `Set the owner channel with forge lane record --input '${recordJson({ ownerChannel: { harness: "<owner chat harness>", thread: "<owner chat thread>" } })}' (fill in the owner's chat harness and thread; Forge asks the owner to approve it). Then run lane next again.`,
      }));
    const { harness, thread } = owner.channel;
    if (!sameChannel(owner.channel, channel))
      return holdOwned(actions, ids, current, (action) => ({
        ...quiet(action),
        step: "owner",
        kind: "hand-to-owner",
        why: `${quoteDisplayText(action.why)}. This session is not the owner channel (${quoteDisplayText(harness)}, ${quoteDisplayText(thread)}).`,
        expect:
          "nothing from this session; hand this to the owner channel and stop",
      }));
    const open: Ask[] = [];
    let highest = 0;
    for (const row of state.list("autopilot-ask:")) {
      if (!validAsk(row.value))
        throw new StateProblem(`${row.key} is not a valid ask`);
      highest = Math.max(highest, row.value.batch ?? 0);
      if (openAsk(row.value)) open.push(row.value);
    }
    // A gated ask is sent only once it carries the request id the reply will be bound to.
    const ready = open
      .filter((ask) => !ask.gated || ask.gated.request !== undefined)
      .sort((a, b) =>
        a.queuedAt === b.queuedAt
          ? a.lane.localeCompare(b.lane)
          : a.queuedAt.localeCompare(b.queuedAt),
      );
    const last =
      owner.sentAt === undefined ? undefined : Date.parse(owner.sentAt);
    const due =
      owner.clarify !== undefined ||
      ready.some((ask) => ask.status === "queued" && ask.urgent) ||
      (ready.length > 0 &&
        (last === undefined || now - last >= OWNER_WINDOW_MS));
    const carrier = actions.find(
      (action) =>
        action.kind === "pause" &&
        ready.some((ask) => ask.lane === ids.stored(action.lane)),
    );
    let message: string | undefined;
    let seq = 0;
    if (due && carrier) {
      // A rebuilt global record must not restart numbering: asks remember the numbers they were sent in.
      seq = Math.max(owner.seq ?? owner.batch?.seq ?? 0, highest) + 1;
      message = composeMessage(
        seq,
        ready,
        digestLine(state, ids, owner.sentAt),
        owner.clarify,
        owner.allOrNothing === true,
      );
      for (const ask of ready) {
        const row = readAsk(state, ask.lane)!;
        const sent = saveAsk(
          state,
          { ...row.value, status: "sent", batch: seq },
          row.revision,
        );
        if (current.has(ask.lane)) current.set(ask.lane, sent.value);
      }
      owner.batch = { seq, items: ready.map((ask) => ask.lane) };
      owner.seq = seq;
      owner.sentAt = at;
      delete owner.clarify;
      delete owner.allOrNothing;
      saveGlobal();
    }
    const next =
      last === undefined ? at : new Date(last + OWNER_WINDOW_MS).toISOString();
    return actions.map((action): TailAction => {
      const ask = current.get(ids.stored(action.lane));
      if (action.kind !== "pause" || ask === undefined) return action;
      if (settledAsk(ask)) return settledAction(action, ask);
      if (ask.gated && ask.gated.request === undefined)
        return {
          ...quiet(action),
          kind: "forge",
          argv: [
            "forge",
            "lane",
            "resume",
            ...(ask.gated.input.all === true ? ["--all"] : [ask.issue]),
          ],
          why: `${quoteDisplayText(action.why)}. The owner's approval needs a request id first.`,
          expect: `Run this once without approval; it fails with APPROVAL_REQUIRED and a request id. Record it with: forge lane record --input '${recordJson({ id: ask.issue, request: "<request id>", scope: ask.gated.input })}'. Do not ask the owner yet.`,
        };
      if (message !== undefined && action === carrier)
        return {
          ...quiet(action),
          step: "owner",
          kind: "ask-owner",
          n: seq,
          why: `${ready.length} lane${ready.length === 1 ? "" : "s"} need the owner`,
          expect: `Send this text as your reply in this chat. When the owner answers, record it verbatim with: forge lane record --input '${recordJson({ reply: `<their words, including #${seq}>`, source: { harness, thread, message: "<message id>" } })}'`,
          ask: message,
        };
      return {
        ...quiet(action),
        kind: "wait",
        why:
          message !== undefined && ask.batch === seq
            ? `${quoteDisplayText(action.why)}. This lane is asked in the owner message sent in this call.`
            : `${quoteDisplayText(action.why)}. Queued for the owner; the next message is due ${next}.`,
        expect:
          "the owner's reply; Forge guesses nothing and the lane stays paused",
      };
    });
  } catch (error) {
    if (error instanceof StateProblem) return direct();
    throw error;
  }
}
/** A lane with an answered ask hands its chosen option to the driver before anything else. */
async function laneStep(
  call: HandlerCall<NextInput>,
  id: string,
): Promise<TailAction> {
  const { state, ids } = bind(call.services, call.config),
    shown = ids.shown(id);
  let row: AskRow | undefined;
  try {
    row = readAsk(state, id);
  } catch (error) {
    if (!(error instanceof StateProblem)) throw error;
    return guardPause(
      shown,
      error.message,
      "Forge cannot trust this stored ask, so the lane stays paused. Repair or remove the record, then run lane next again.",
      error.message,
    );
  }
  const ask = row?.value;
  if (ask?.status !== "answered" || ask.answer === undefined)
    return await guardedNext(call, id);
  // A stored answer never outranks the kill switch. Autopilot off returns only the guard's pause.
  // A stop flag lets through one thing: the owner-approved resume of exactly this lane's stop.
  try {
    const flags = readGlobal(state).value;
    const scope = flags.stopAll !== undefined ? { all: true } : { id: shown };
    const resumes =
      ask.answer.approval !== undefined &&
      ask.gated?.op === "lane.resume" &&
      canonical(ask.gated.input) === canonical(scope);
    if (
      !limitsOf(call.config).enabled ||
      ((flags.stopAll !== undefined || flags.stopped[id] !== undefined) &&
        !resumes)
    )
      return await guardedNext(call, id);
  } catch (error) {
    if (!(error instanceof StateProblem)) throw error;
    return await guardedNext(call, id);
  }
  const chosen = ask.options.find(
    (option) => option.label === ask.answer!.label,
  );
  return {
    lane: shown,
    step: "owner",
    n: ask.n ?? 0,
    kind: "harness",
    why: `The owner chose ${chosen?.label ?? quoteDisplayText(String(ask.answer.label))}${chosen ? ` (${displayOption(ask, chosen)})` : ""} on ${quoteDisplayText(clip(ask.reason, 120))}. Their words: ${quoteDisplayText(clip(ask.answer.quote, 300))}.`,
    expect: `Do what they chose${ask.answer.approval ? ", passing the approval to the gated operation" : ""}, then record it with: forge lane record --input '${recordJson({ id: shown, action: ask.n ?? 0, result: JSON.stringify({ done: true }) })}'`,
    budget: { actions: 0, records: 0 },
    ...(ask.answer.approval ? { approval: ask.answer.approval } : {}),
  };
}
/**
 * Names the session whose replies count. The runtime has already required the owner's relayed
 * approval for this exact input; a bare handler call never reaches here from the CLI without it.
 */
function setOwnerChannel(call: HandlerCall<TailRecordInput>): {
  lane: string;
  step: string;
  n: number;
  recorded: true;
} {
  const { input, services } = call;
  const state = client(services);
  const channel = input.ownerChannel;
  if (!isChannel(channel))
    return fail("INPUT_INVALID", "ownerChannel needs a harness and a thread");
  const global = readGlobalOrRefuse(state);
  const owner = global.value.owner;
  // A different channel starts clean: an old message and reply window never carry over.
  if (owner === undefined || !sameChannel(owner.channel, channel)) {
    const seq = owner?.seq ?? owner?.batch?.seq;
    global.value.owner = {
      channel: { harness: channel.harness, thread: channel.thread },
      ...(seq === undefined ? {} : { seq }),
    };
    persist(state, GLOBAL, global.value, global.revision);
  }
  return { lane: "owner", step: "owner", n: 0, recorded: true };
}
/** Records the owner's reply verbatim and maps it; a reply that does not map keeps every lane paused. */
function ownerReply(call: HandlerCall<TailRecordInput>): ReplyResult {
  const { input, services } = call;
  const state = client(services);
  const { reply, source } = input;
  if (
    !nonEmpty(reply) ||
    reply.length > 2000 ||
    !isMap(source) ||
    !nonEmpty(source.harness) ||
    !nonEmpty(source.thread) ||
    (source.message !== undefined && !nonEmpty(source.message))
  )
    return fail(
      "INPUT_INVALID",
      "A reply needs the owner's words (at most 2000 characters) and a source with harness, thread and message",
    );
  const global = readGlobalOrRefuse(state);
  const owner = global.value.owner;
  if (owner?.batch === undefined || owner.batch.replied === true)
    return fail("INPUT_CONFLICT", "No owner message is waiting for a reply");
  if (!sameChannel(owner.channel, source))
    return fail(
      "INPUT_CONFLICT",
      `The reply is not from the owner channel (${owner.channel.harness}, ${owner.channel.thread}); nothing was recorded`,
    );
  const quote = reply.trim();
  const numbered = messageNumber(quote, source);
  if (numbered === undefined)
    return fail(
      "INPUT_INVALID",
      `Name the message this answers with its number, like "#${owner.batch.seq} 1A 2B"; nothing was recorded and every lane stays paused`,
    );
  if (numbered !== owner.batch.seq)
    return fail(
      "INPUT_CONFLICT",
      `This reply answers message #${numbered} but the latest is #${owner.batch.seq}; nothing was recorded, every lane stays paused and the owner is asked again`,
    );
  const at = stamp(state);
  const batch = owner.batch;
  const rows = batch.items.map(
    (id): AskRow =>
      conflictingAsk(state, id) ??
      fail("INPUT_CONFLICT", `${ASK(id)} is missing`),
  );
  const mapped = mapReply(
    quote.replace(LEADING_NUMBER, " "),
    rows.map((row) => row.value),
  );
  // A resume bound to {all:true} clears every stop, so it needs every ask bound to that same
  // request to choose resume. Any hold or missing ask means nothing is approved and nothing moves.
  const resumesAll = (ask: Ask, label: string | undefined): boolean =>
    ask.gated?.input.all === true &&
    ask.options.find((option) => option.label === label)?.approve === true;
  const approving = new Set<string>();
  rows.forEach((row, index) => {
    const ask = row.value;
    if (
      mapped &&
      ask.status === "sent" &&
      ask.batch === batch.seq &&
      ask.gated?.request !== undefined &&
      resumesAll(ask, mapped[index])
    )
      approving.add(ask.gated.request);
  });
  const partial = [...approving].some((request) =>
    state.list("autopilot-ask:").some((other) => {
      const ask = other.value;
      if (!validAsk(ask) || !openAsk(ask) || ask.gated?.request !== request)
        return false;
      const at = rows.findIndex((row) => row.value.lane === ask.lane);
      return !(
        at >= 0 &&
        ask.status === "sent" &&
        ask.batch === batch.seq &&
        resumesAll(ask, mapped?.[at])
      );
    }),
  );
  const labels = partial ? undefined : mapped;
  const result: ReplyResult = {
    recorded: true,
    mapped: labels !== undefined,
    answers: [],
    approvals: [],
  };
  const heard = source;
  rows.forEach((row, index) => {
    const ask = row.value;
    emit(state, ask.lane, labels ? "reply" : "reply-unmapped", {
      quote,
      ...(labels ? { label: labels[index] } : {}),
      source: heard,
    });
    // Only an ask still waiting on this batch takes the answer; one that changed or resolved does not.
    if (!labels || ask.status !== "sent" || ask.batch !== batch.seq) return;
    const label = labels[index]!;
    const option = ask.options.find((entry) => entry.label === label)!;
    // A reply is an approval only for the gated step the ask carried, never a self-approval (D6).
    const approval: Approval | undefined = approvalFor(
      option.approve,
      ask.gated?.request,
      quote,
      heard,
    );
    saveAsk(
      state,
      {
        ...ask,
        status: option.hold ? "held" : "answered",
        n: batch.seq,
        answer: {
          label,
          quote,
          source: heard,
          at,
          ...(approval ? { approval } : {}),
        },
      },
      row.revision,
    );
    result.answers.push({
      lane: ask.issue,
      label,
      choice: option.text,
      hold: option.hold === true,
    });
    // One resume-all approval, however many lanes share its request.
    if (
      approval &&
      ask.gated &&
      !result.approvals.some(
        (issued) => issued.approval.request === approval.request,
      )
    )
      result.approvals.push({
        lane: ask.issue,
        op: ask.gated.op,
        input: ask.gated.input,
        approval,
      });
  });
  if (labels) {
    batch.replied = true;
    delete owner.clarify;
    delete owner.allOrNothing;
  } else {
    owner.clarify = clip(quote, 2000);
    if (partial) owner.allOrNothing = true;
    else delete owner.allOrNothing;
  }
  persist(state, GLOBAL, global.value, global.revision);
  return result;
}
/** Closes the open owner decision once the driver has done what the owner chose. */
function ownerDecision(
  state: LeaseStateClient,
  id: string,
  action: number,
  result: string,
): { lane: string; step: string; n: number; recorded: true } | undefined {
  const row = conflictingAsk(state, id);
  if (row?.value.status !== "answered" || row.value.n !== action)
    return undefined;
  let done: unknown;
  try {
    done = JSON.parse(result);
  } catch {
    return fail("INPUT_INVALID", "result must be JSON");
  }
  if (!isMap(done) || done.done !== true)
    return fail("INPUT_INVALID", 'an owner decision needs {"done":true}');
  saveAsk(state, { ...row.value, status: "done" }, row.revision);
  emit(state, id, "decision-done", { label: row.value.answer?.label });
  return { lane: row.value.issue, step: "owner", n: action, recorded: true };
}
/** Attaches a gated step's request id to every open ask waiting on that same operation. */
function ownerRequest(call: HandlerCall<TailRecordInput>): {
  lane: string;
  step: string;
  n: number;
  recorded: true;
} {
  const { input, services, config } = call;
  const { state, ids, id } = issueTarget(services, config, input.id!);
  const { request, scope, replaces } = input;
  if (
    !nonEmpty(request) ||
    !/^[A-Za-z0-9-]{1,200}$/.test(request) ||
    !isMap(scope) ||
    (replaces !== undefined &&
      (!nonEmpty(replaces) || !/^[A-Za-z0-9-]{1,200}$/.test(replaces)))
  )
    return fail(
      "INPUT_INVALID",
      "Give the request id from APPROVAL_REQUIRED and the scope it was asked for",
    );
  const row = conflictingAsk(state, id);
  const gate = row?.value.gated;
  // A renewal also reaches an ask whose owner answer carries the dead request; a hold or a done ask never.
  const renewable = openAsk(row?.value) || row?.value.status === "answered";
  if (
    !row ||
    !gate ||
    !(replaces === undefined ? openAsk(row.value) : renewable)
  )
    return fail(
      "INPUT_CONFLICT",
      `${input.id} has no open gated ask waiting for a request id`,
    );
  // The runtime already checked that this request is pending and bound to this scope. The scope
  // must also be exactly what the ask waits on, or an approval for one step could ride on another.
  if (canonical(scope) !== canonical(gate.input))
    return fail(
      "INPUT_CONFLICT",
      `The request is for ${canonical(scope)} but ${input.id} waits on ${canonical(gate.input)}`,
    );
  if (gate.request === request)
    return fail(
      "INPUT_CONFLICT",
      "That request id is already recorded for this ask",
    );
  if (gate.request !== undefined && replaces === undefined)
    return fail(
      "INPUT_CONFLICT",
      "This ask already has a request id; it is not replaced",
    );
  if (replaces !== undefined && replaces !== gate.request)
    return fail(
      "INPUT_CONFLICT",
      gate.request === undefined
        ? "This ask has no request id to replace"
        : "replaces names a request this ask does not carry",
    );
  // The runtime already reported the replaced request as expired or used. Every ask on it is asked
  // again, bound to the new id; an answer given for the old id is dropped, never carried over.
  if (replaces !== undefined) {
    const at = stamp(state);
    for (const other of state.list("autopilot-ask:")) {
      const ask = other.value;
      if (
        !validAsk(ask) ||
        !(openAsk(ask) || ask.status === "answered") ||
        ask.gated?.request !== replaces ||
        ask.gated.op !== gate.op ||
        canonical(ask.gated.input) !== canonical(gate.input)
      )
        continue;
      const { answer: _answer, batch: _batch, n: _n, ...rest } = ask;
      persist(
        state,
        other.key,
        {
          ...rest,
          gated: { ...ask.gated, request },
          queuedAt: at,
          status: "queued",
        },
        other.revision,
      );
    }
    emit(state, id, "request-renewed", { replaces, request });
    return { lane: ids.shown(id), step: "owner", n: 0, recorded: true };
  }
  for (const other of state.list("autopilot-ask:")) {
    const ask = other.value;
    if (
      !validAsk(ask) ||
      !openAsk(ask) ||
      !ask.gated ||
      ask.gated.request !== undefined
    )
      continue;
    if (
      ask.gated.op !== gate.op ||
      canonical(ask.gated.input) !== canonical(gate.input)
    )
      continue;
    persist(
      state,
      other.key,
      { ...ask, gated: { ...ask.gated, request } },
      other.revision,
    );
  }
  return { lane: ids.shown(id), step: "owner", n: 0, recorded: true };
}
async function laneNext(
  call: HandlerCall<NextInput>,
): Promise<TailAction | { actions: TailAction[] }> {
  const { input, services, config } = call;
  const { state, ids } = bind(services, config);
  if (input.all === true) {
    if (input.id !== undefined || input.pr !== undefined || input.head)
      fail("INPUT_INVALID", "--all takes no id, pr or head");
    const actions: TailAction[] = [];
    for (const id of activeLanes(state, laneFiles(services))) {
      try {
        actions.push(await laneStep(call, id));
      } catch (error) {
        if (error instanceof RuntimeWriteRefusal) throw error;
        // One lane that cannot be read never hides the others, and never acts.
        actions.push(
          guardPause(
            ids.shown(id),
            "Forge could not decide this lane's next action",
            "Check this lane by hand and tell me what to do.",
            error instanceof Error ? error.message : String(error),
          ),
        );
      }
    }
    return { actions: ownerRoute(call, actions) };
  }
  if (input.id === undefined)
    return fail("INPUT_INVALID", "Give a lane id or --all");
  const [routed] = ownerRoute(call, [
    await laneStep(call, ids.stored(input.id)),
  ]);
  return routed!;
}
function requireScope(input: StopInput): void {
  if ((input.all === true) === (input.id !== undefined))
    fail("INPUT_INVALID", "Give exactly one of a lane id or --all");
}
function laneStop(call: HandlerCall<StopInput>): {
  stopped: string;
  at: string;
} {
  const { input, services, config } = call;
  const { state, ids } = bind(services, config);
  requireScope(input);
  const record = state.get(GLOBAL);
  refuseFrozenRecord(record);
  const at = stamp(state);
  const revision = record?.revision ?? 0;
  let value: GlobalState;
  let scope = "all";
  try {
    value = globalValue(record);
  } catch (error) {
    if (!(error instanceof StateProblem)) throw error;
    persist(state, GLOBAL, { stopAll: at, stopped: {} }, revision);
    return { stopped: "all", at };
  }
  if (input.all === true) value.stopAll ??= at;
  else {
    const id = ids.stored(input.id!);
    get(state, id, input.id);
    scope = ids.shown(id);
    value.stopped[id] ??= at;
  }
  persist(state, GLOBAL, value, revision);
  return { stopped: scope, at };
}
function laneResume(call: HandlerCall<ResumeInput>): { resumed: string } {
  const { input, services, config } = call;
  const { state, ids } = bind(services, config);
  requireScope(input);
  const { value, revision } = readGlobalOrRefuse(state);
  let scope = "all";
  if (input.all === true) {
    delete value.stopAll;
    value.stopped = {};
  } else {
    const id = ids.stored(input.id!);
    if (value.stopAll !== undefined)
      fail("INPUT_CONFLICT", "All lanes are stopped; resume all of them");
    delete value.stopped[id];
    scope = ids.shown(id);
  }
  value.resumed = {
    at: stamp(state),
    scope,
    ...(input.approval?.quote === undefined
      ? {}
      : { quote: input.approval.quote.slice(0, 2000) }),
  };
  persist(state, GLOBAL, value, revision);
  // A resume is a state change: a hold the owner chose for the old pause no longer applies.
  for (const row of state.list("autopilot-ask:")) {
    const ask = row.value;
    if (
      validAsk(ask) &&
      heldAsk(ask) &&
      (input.all === true || ask.lane === ids.stored(input.id!))
    )
      persist(state, row.key, { ...ask, status: "done" }, row.revision);
  }
  return { resumed: scope };
}
function readGlobalOrRefuse(state: LeaseStateClient) {
  try {
    return readGlobal(state);
  } catch (error) {
    if (!(error instanceof StateProblem)) throw error;
    return fail("INPUT_INVALID", `${error.message}; repair or remove it first`);
  }
}
function laneFreeze(call: HandlerCall<Record<string, never>>): FreezeState {
  const state = client(call.services);
  const { value, revision } = readGlobalOrRefuse(state);
  if (value.frozen === undefined) {
    value.frozen = stamp(state);
    persist(state, GLOBAL, value, revision);
  }
  return { frozen: true, at: value.frozen };
}
function laneUnfreeze(call: HandlerCall<Record<string, never>>): FreezeState {
  const state = client(call.services);
  const { value, revision } = readGlobalOrRefuse(state);
  if (value.frozen !== undefined) {
    delete value.frozen;
    persist(state, GLOBAL, value, revision);
  }
  return { frozen: false };
}
type PinnedRead = { readonly key: string; readonly expectRevision: number };
function pinned(state: LeaseStateClient, read: PinnedRead): LeaseStateClient {
  const pin = <
    T extends { readonly readSet?: readonly PinnedRead[] | undefined },
  >(
    options: T,
  ): T & { readonly readSet: readonly PinnedRead[] } => ({
    ...options,
    readSet: options.readSet?.some(
      (entry) =>
        entry.key === read.key && entry.expectRevision === read.expectRevision,
    )
      ? options.readSet
      : [...(options.readSet ?? []), read],
  });
  return {
    ...state,
    put: (...[key, value, options]: Parameters<LeaseStateClient["put"]>) =>
      state.put(key, value, pin(options)),
    putMany: (...[entries, options]: Parameters<LeaseStateClient["putMany"]>) =>
      state.putMany(entries, pin(options ?? {})),
    putNext: (
      ...[prefix, build, options]: Parameters<LeaseStateClient["putNext"]>
    ) =>
      state.putNext(
        prefix,
        (key, number) => {
          const built = build(key, number);
          return pin(built);
        },
        options,
      ),
    acquire: (
      ...[subject, duration, options]: Parameters<LeaseStateClient["acquire"]>
    ) => state.acquire(subject, duration, pin(options ?? {})),
    renew: (
      ...[subject, duration, options]: Parameters<LeaseStateClient["renew"]>
    ) => state.renew(subject, duration, pin(options ?? {})),
    release: (subject, options) => state.release(subject, pin(options ?? {})),
    releaseOwn: (subject, options) =>
      state.releaseOwn(subject, pin(options ?? {})),
    appendLandingComment: (input, options) =>
      state.appendLandingComment(input, pin(options ?? {})),
    delete: (...[key, options]: Parameters<LeaseStateClient["delete"]>) =>
      state.delete(key, pin(options)),
    withOwnLease: (subject) => pinned(state.withOwnLease(subject), read),
  };
}
function refuseFrozenRecord(record: StateRecord | undefined): void {
  const value = record?.value;
  if (isMap(value) && value.frozen !== undefined)
    fail(
      "UNAVAILABLE",
      `The local tracker store has been frozen since ${isTime(value.frozen) ? value.frozen : "an unreadable time"} and no longer accepts writes.`,
      {
        repair:
          "Bind this checkout to the cloud project with forge auth login, then use the cloud-served forge issue commands. Do not lift the freeze from a session; only the owner can.",
      },
    );
}
function freezeRead(state: LeaseStateClient): PinnedRead {
  const record = state.get(GLOBAL);
  refuseFrozenRecord(record);
  return { key: GLOBAL, expectRevision: record?.revision ?? 0 };
}
function pinFreeze(state: LeaseStateClient): LeaseStateClient {
  return pinned(state, freezeRead(state));
}
function refuseFrozen(services: unknown): object {
  return {
    ...(services as object),
    state: pinFreeze(client(services)),
  };
}
const FROZEN_WRITES = [
  "issue.create",
  "issue.update",
  "issue.comment",
  "issue.claim",
  "issue.renew",
  "issue.release",
  "issue.close",
  "issue.call",
  "issue.checkpoint",
  "issue.dep",
  "issue.link",
  "issue.invite",
  "issue.join",
  "issue.leave",
  "attempt.slots",
  "attempt.reserve",
  "attempt.release",
  "attempt.evidence",
  "attempt.select",
  "attempt.note",
  "lane.attempt",
  "lane.close",
];
async function laneStatus(
  call: HandlerCall<Record<string, never>>,
): Promise<LaneStatus> {
  const { services, config } = call;
  const { state, ids } = bind(services, config),
    limits = limitsOf(config),
    files = laneFiles(services),
    pendingCloses = pendingCloseList(files, ids),
    lanes = await activeAttemptLanes(
      services,
      laneRegistry(files).lanes,
      call.signal,
      call.deadline,
    ),
    listed = activeLanes(state, files);
  let flags: GlobalState;
  let holding: number;
  let rows: LaneRow[];
  try {
    flags = readGlobal(state).value;
    // Count slots the way lane start does, so the two never disagree on the cap.
    holding = lanes.filter((lane) => holdsSlot(state, lane)).length;
    rows = [
      ...listed.map((id) => ({ id, attempt: undefined })),
      ...lanes
        .filter((lane) => lane.attempt !== undefined)
        .map((lane) => ({
          id: laneIssueIdentity(lane),
          attempt: lane.attempt,
        })),
    ].map(({ id, attempt }) => {
      const used = usageOf(state, ids, id, limits);
      const recorded = beforeMerge(state, id);
      return {
        id: ids.shown(id),
        ...(attempt === undefined ? {} : { attempt }),
        step: used.journal?.step ?? recorded.step ?? "before merge",
        ...(used.journal || recorded.pr
          ? { pr: used.journal?.pr ?? recorded.pr! }
          : {}),
        stopped: flags.stopAll !== undefined || flags.stopped[id] !== undefined,
        calls: used.calls,
        activeHours: used.activeHours,
        rounds: used.rounds,
      };
    });
  } catch (error) {
    if (!(error instanceof StateProblem)) throw error;
    // Unreadable state holds every start; a bad global record also counts as stopped.
    return {
      enabled: limits.enabled,
      stopped: error.global,
      stoppedLanes: [],
      hold: `hold: ${error.message}`,
      pendingCloses,
      lanes: [],
    };
  }
  let load: Load | undefined;
  try {
    load = await (
      services as { environment?: Partial<EnvironmentService> }
    ).environment?.load?.();
  } catch {
    load = undefined;
  }
  if (!validLoad(load)) load = undefined;
  const decision = startDecision(holding, limits, load);
  return {
    enabled: limits.enabled,
    stopped: flags.stopAll !== undefined,
    stoppedLanes: Object.keys(flags.stopped).map(ids.shown),
    ...(decision.start ? {} : { hold: `hold: ${decision.reason}` }),
    ...(load ? { load } : {}),
    pendingCloses,
    lanes: rows,
  };
}
function laneRecord(call: HandlerCall<TailRecordInput>):
  | {
      lane: string;
      step: string;
      n: number;
      recorded: true;
    }
  | ReplyResult {
  const { input, services, config } = call;
  if (input.ownerChannel !== undefined) {
    if (
      Object.keys(input).some(
        (name) => !["ownerChannel", "approval"].includes(name),
      )
    )
      return fail(
        "INPUT_INVALID",
        "Give the owner channel on its own, with its approval",
      );
    return setOwnerChannel(call);
  }
  if (input.approval !== undefined)
    return fail("INPUT_INVALID", "An approval goes only with an owner channel");
  if (input.reply !== undefined || input.source !== undefined) {
    if (
      input.id !== undefined ||
      input.action !== undefined ||
      input.result !== undefined ||
      input.mergeGate !== undefined ||
      input.request !== undefined ||
      input.replaces !== undefined
    )
      return fail("INPUT_INVALID", "Give a reply and its source on their own");
    return ownerReply(call);
  }
  if (input.id === undefined)
    return fail("INPUT_INVALID", "Give a lane id, or a reply with its source");
  const { state, ids, id } = existingIssue(services, config, input.id);
  if (input.replaces !== undefined && input.request === undefined)
    return fail("INPUT_INVALID", "replaces goes with a new request id");
  if (input.request !== undefined) {
    if (
      input.action !== undefined ||
      input.result !== undefined ||
      input.mergeGate !== undefined
    )
      return fail(
        "INPUT_INVALID",
        "Give a request id on its own, not with an action or verdict",
      );
    return ownerRequest(call);
  }
  const gate = input.mergeGate;
  if (gate !== undefined) {
    if (input.action !== undefined || input.result !== undefined)
      return fail(
        "INPUT_INVALID",
        "Give a merge-gate verdict or an action result, not both",
      );
    if (
      !isCommit(gate.head) ||
      (gate.verdict !== "MERGE" && gate.verdict !== "FIX") ||
      typeof gate.reviewer !== "string" ||
      !gate.reviewer.trim() ||
      gate.reviewer.length > 200
    )
      return fail(
        "INPUT_INVALID",
        'merge-gate needs {"head":"<full sha>","verdict":"MERGE"|"FIX","reviewer":"<who>"}',
      );
    const verdict: MergeVerdict = {
      head: gate.head.toLowerCase(),
      verdict: gate.verdict,
      reviewer: gate.reviewer.trim(),
      at: stamp(state),
    };
    // Only the newest verdict is kept; one for another head never counts for this one.
    persist(
      state,
      MERGE_KEY(id),
      verdict,
      state.get(MERGE_KEY(id))?.revision ?? 0,
    );
    emit(state, id, "merge-gate", verdict);
    return { lane: ids.shown(id), step: "merge", n: 0, recorded: true };
  }
  if (input.action === undefined || input.result === undefined)
    return fail("INPUT_INVALID", "Give action and result, or mergeGate");
  const action = input.action,
    resultText = input.result;
  const decision = ownerDecision(state, id, action, resultText);
  if (decision) return decision;
  const record = state.get(journalKey(id));
  const saved = record?.value as Journal | undefined;
  if (!record || !saved)
    return fail(
      "NOT_FOUND",
      `No autopilot journal for ${input.id}; run lane next first`,
    );
  if (saved.step === "done")
    return fail(
      "INPUT_CONFLICT",
      "The tail is done; there is nothing to record",
    );
  let parsed: unknown;
  try {
    parsed = JSON.parse(resultText);
  } catch {
    return fail("INPUT_INVALID", "result must be JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    return fail("INPUT_INVALID", "result must be a JSON object");
  const result = parsed as Record<string, unknown>;
  const journal = cloneJournal(saved);
  journal.counters.records += 1;
  const open = saved.action;
  // A correction to a named target applies even when no action is open yet.
  if ("drop" in result || "replace" in result) {
    if (typeof result.reason !== "string" || !result.reason.trim())
      return fail("INPUT_INVALID", "A correction needs a nonempty reason");
    const swap = "replace" in result;
    const named = (value: unknown, label: string): string => {
      if (typeof value !== "string" || !value.trim())
        return fail("INPUT_INVALID", `${label} must be an issue id string`);
      return ids.stored(value);
    };
    if (swap === "drop" in result)
      return fail("INPUT_INVALID", "Give exactly one of drop or replace");
    const replace = result.replace as { from?: unknown; to?: unknown };
    if (swap && (typeof replace !== "object" || replace === null))
      return fail("INPUT_INVALID", "replace must be {from, to}");
    const from = named(
      swap ? replace.from : result.drop,
      swap ? "from" : "drop",
    );
    if (!journal.named.includes(from))
      return fail(
        "INPUT_INVALID",
        `${ids.shown(from)} is not a named closing target for ${input.id}`,
      );
    const to = swap ? named(replace.to, "to") : undefined;
    journal.named = journal.named.filter((name) => name !== from);
    if (to !== undefined && to !== id && !journal.named.includes(to))
      journal.named.push(to);
    persist(state, journalKey(id), journal, record.revision);
    emit(state, id, "correct", {
      dropped: ids.shown(from),
      ...(to === undefined ? {} : { replacedBy: ids.shown(to) }),
      reason: result.reason.slice(0, 500),
    });
    return {
      lane: ids.shown(id),
      step: saved.step,
      n: action,
      recorded: true,
    };
  }
  if (!open || open.n !== action)
    return fail(
      "INPUT_CONFLICT",
      `Action ${action} is not the open action (${open ? `${open.n}, step ${open.step}` : "none"}); run lane next again`,
    );
  if (open.step === "receipt") {
    if (!validReceipt(result.receipt))
      return fail("INPUT_INVALID", 'receipt step needs {"receipt":"<id>"}');
    journal.receipt = result.receipt;
  } else if (open.step === "rebuild") {
    if (
      typeof result.exitCode !== "number" ||
      !Number.isInteger(result.exitCode)
    )
      return fail("INPUT_INVALID", 'rebuild step needs {"exitCode":<integer>}');
    const argv = (config as WorkConfig | undefined)?.lanes?.autopilot?.rebuild
      ?.argv;
    journal.recorded.rebuild = {
      exitCode: result.exitCode,
      ...(argv ? { argv: [...argv] } : {}),
    };
  } else if (open.step === "unwatch") {
    if (result.done !== true)
      return fail("INPUT_INVALID", 'unwatch step needs {"done":true}');
    journal.recorded.unwatch = { done: true };
  }
  // close and issues are verified from facts on the next lane.next; recording only acknowledges them.
  persist(state, journalKey(id), journal, record.revision);
  emit(state, id, "record", {
    step: open.step,
    n: open.n,
    result: resultText.slice(0, 2000),
  });
  return { lane: ids.shown(id), step: open.step, n: open.n, recorded: true };
}
const evidenceKey = (id: string) => "lane-evidence:" + id;
type LaneEvidenceBinding = {
  workspace: string;
  branch: string;
  head: string;
  digest: string;
  pr: string;
  generation: number;
  kind: "ci-observe" | "gate" | "reserve-fix";
};
type LaneEvidenceInput = ItemRef &
  LaneEvidenceBinding & {
    expectRevision: number;
    transition: "reserve" | "settle";
    reservation?: number;
    result?: "observed" | "PASS" | "FAIL" | "INCOMPLETE" | "reserved";
  };
type LaneEvidence = LaneEvidenceBinding & {
  holder: LeaseHolder;
  reservation: number;
  phase: "reserved" | "settled";
  startedAt: string;
  actions: number;
  reviewRounds: number;
  ciFixRounds: number;
};

function laneEvidence({
  input,
  services,
  config,
}: HandlerCall<LaneEvidenceInput>): StateRecord {
  let state: LeaseStateClient;
  try {
    state = client(services);
  } catch {
    return fail("UNAVAILABLE", "Lane evidence requires local state authority");
  }
  const {
    id: given,
    transition,
    expectRevision,
    reservation,
    result,
    ...binding
  } = input;
  binding.head = binding.head.toLowerCase();
  const id = idsFor(state, config).stored(given),
    subject = key(id);
  const files = laneFiles(services);
  const lock = files.lock([registryLock], { recoverDeadOwner: true });
  try {
    const lanes = laneRegistry(files).lanes.filter(
      (lane) => !lane.attempt && laneIssueIdentity(lane) === id,
    );
    const lane = lanes[0];
    if (!lane) fail("NOT_FOUND", "No registered lane for this issue");
    if (
      lanes.length !== 1 ||
      lane.worktree !== binding.workspace ||
      lane.branch !== binding.branch ||
      QUALIFIED.exec(lane.issue)?.[2] !== id.slice(STORED.length)
    )
      fail("INPUT_CONFLICT", "Lane registry differs from the evidence binding");
    const issue = get(state, id, given);
    const global = state.get(GLOBAL),
      limits = limitsOf(config);
    if (stored(issue).status !== "open")
      fail("INPUT_CONFLICT", "Lane issue is closed");
    refuseFrozenRecord(global);
    try {
      const flags = globalValue(global);
      if (!limits.enabled || flags.stopAll || flags.stopped[id])
        fail("INPUT_CONFLICT", "Lane is stopped or autopilot is disabled");
    } catch (error) {
      if (error instanceof StateProblem) fail("UNAVAILABLE", error.message);
      throw error;
    }
    const holder = state.holder(),
      lease = state.lease(subject),
      now = state.now();
    if (
      !lease ||
      lease.releasedAt !== undefined ||
      !matches(lease.holder, holder)
    )
      fail("LEASE_NOT_HELD", "Lane lease is not held by this session");
    if (Date.parse(lease.expiresAt) <= now)
      fail("LEASE_EXPIRED", "Lane lease expired");
    if (
      lease.generation !== binding.generation ||
      state.heldGeneration(subject) !== binding.generation
    )
      fail("LEASE_STALE", "Lane lease generation changed");

    const recordKey = evidenceKey(id),
      prior = state.get(recordKey);
    if ((prior?.revision ?? 0) !== expectRevision)
      fail("REVISION_CONFLICT", "Lane evidence revision changed");
    const saved = prior?.value as LaneEvidence | undefined;
    const write = (value: object) =>
      persist(state, recordKey, value, expectRevision, subject, [
        { key: subject, expectRevision: issue.revision },
        { key: GLOBAL, expectRevision: global?.revision ?? 0 },
      ]);

    if (transition === "settle") {
      if (
        saved?.phase !== "reserved" ||
        saved.reservation !== reservation ||
        !matches(saved.holder, holder) ||
        Object.entries(binding).some(
          ([field, expected]) =>
            saved[field as keyof LaneEvidenceBinding] !== expected,
        )
      )
        fail(
          "INPUT_CONFLICT",
          "Settlement differs from the pending reservation",
        );
      return write({ ...saved, phase: "settled", result });
    }
    if (saved?.phase === "reserved")
      fail("INPUT_CONFLICT", "Lane has a pending reservation");
    const startedAt = saved?.startedAt ?? new Date(now).toISOString();
    if (
      (saved?.actions ?? 0) >= limits.calls ||
      (saved?.reviewRounds ?? 0) >= limits.reviewRounds ||
      (saved?.ciFixRounds ?? 0) >= limits.ciFixRounds ||
      now - Date.parse(startedAt) >= limits.activeHours * 3_600_000
    )
      fail("INPUT_CONFLICT", "Lane evidence budget exhausted");
    const usage = {
      actions: (saved?.actions ?? 0) + 1,
      reviewRounds:
        (saved?.reviewRounds ?? 0) + Number(binding.kind === "gate"),
      ciFixRounds:
        (saved?.ciFixRounds ?? 0) + Number(binding.kind === "reserve-fix"),
    };
    return write({
      ...binding,
      ...usage,
      id,
      holder,
      startedAt,
      reservation: (saved?.reservation ?? 0) + 1,
      phase: "reserved",
    });
  } finally {
    releaseRefLock(lock);
  }
}
function claimBlockers(
  state: LeaseStateClient,
  graph: ReturnType<typeof dependencyGraph>,
  value: Stored,
  ids: Ids,
) {
  return blockedBy(graph, value).map((dependency) => ({
    id: ids.shown(dependency),
    ...holder(state, dependency),
  }));
}
type ClaimBlockers = ReturnType<typeof claimBlockers>;
function refuseClaimBlocked(
  graph: ReturnType<typeof dependencyGraph>,
  ids: Ids,
  blockers: ClaimBlockers,
): never {
  return fail(
    "CLAIM_BLOCKED",
    blockers
      .map(
        (b) =>
          `${b.id} (${graph.read(ids.stored(b.id)) ? "open" : "missing"}) ${b.holder ? JSON.stringify(b.holder) : ""}`,
      )
      .join(", "),
    {
      observed: { blockers },
      repair:
        "Pass --reason with a non-empty explanation to claim blocked work.",
    },
  );
}
const claimWarnings = (blockers: ClaimBlockers) =>
  blockers.length ? { warnings: [{ code: "CLAIMED_BLOCKED", blockers }] } : {};
function dependencyReads(
  graph: ReturnType<typeof dependencyGraph>,
  dependencies: readonly string[],
) {
  return dependencies.map((dependency) => ({
    key: key(dependency),
    expectRevision: graph.read(dependency)?.revision ?? 0,
  }));
}
const REASON_REFUSAL =
  "reason must contain 1 to 65536 characters after trimming";
const listOperation =
  (mode?: "ready" | "blocked" | "stale") =>
  ({ input, services, config }: HandlerCall<WorkListInput>) =>
    list(
      client(services),
      input,
      mode,
      config as WorkConfig | undefined,
      (services as { crypto?: CryptoService }).crypto,
    );
const laneOperations = {
  "lane.control": () =>
    fail("UNAVAILABLE", "Lane control requires a cloud-bound project"),
  "lane.dispatch": () =>
    fail("UNAVAILABLE", "Lane dispatch requires a cloud-bound project"),
  "lane.next": atomicRuntime(laneNext, pinFreeze),
  "lane.stop": atomicRuntime(laneStop),
  "lane.resume": atomicRuntime(laneResume, pinFreeze),
  "lane.freeze": laneFreeze,
  "lane.unfreeze": laneUnfreeze,
  "lane.status": (call) => laneStatus(call),
  "lane.record": atomicRuntime(laneRecord, pinFreeze),
  "lane.evidence": laneEvidence,
  "lane.show": ({ input, services, config }) => {
    const { state, ids } = bind(services, config);
    const issue = issueView(state, ids, ids.stored(input.id), input.id);
    const files = laneFiles(services),
      identity = ids.stored(issue.id);
    let lane = findLane(
      laneRegistry(files).lanes,
      laneKey(identity, input.attempt),
    );
    const journal = closeJournal(files, identity, lane, input.attempt).value;
    if (
      !lane &&
      journal &&
      typeof journal.branch === "string" &&
      typeof journal.worktree === "string"
    )
      lane = {
        issue: issue.id,
        ...(input.attempt === undefined ? {} : { attempt: input.attempt }),
        branch: journal.branch,
        worktree: journal.worktree,
        brief: "",
      };
    if (!lane) fail("NOT_FOUND", `No recorded lane for ${issue.id}`);
    const accepted =
      journal && typeof journal.pr === "number"
        ? (state.get(`landing:${identity}:${journal.pr}`)?.value as
            Record<string, unknown> | undefined)
        : undefined;
    // Only an accepted landing admits historical context; ordinary issue writes stay fenced.
    const lease =
      issue.lease ??
      (issue.status === "closed" &&
      journal?.receipt === issue.receipt &&
      journal?.keepOpen === false &&
      !journal?.dropped &&
      accepted?.id === identity &&
      accepted.pr === journal.pr &&
      accepted.receipt === journal.receipt &&
      accepted.branch === lane.branch &&
      accepted.worktree === lane.worktree &&
      accepted.generation === state.lease(key(identity))?.generation
        ? state.lease(key(identity))
        : undefined);
    const evidence =
      input.attempt === undefined
        ? state.get(evidenceKey(identity))
        : undefined;
    return {
      ...lane,
      issue: issue.id,
      ...(lease ? { lease } : {}),
      ...(evidence ? { evidence } : {}),
    };
  },
  "lane.attempt": (call) => operations["lane.start"](call),
  "lane.start": async ({ input, services, config, signal, deadline }) => {
    const { state, ids, id: issueId } = issueTarget(services, config, input.id);
    const issue = issueView(state, ids, issueId, input.id);
    if (issue.status === "closed")
      fail("INPUT_CONFLICT", `Issue ${issue.id} is closed`);
    let attemptState: LeaseStateClient | undefined;
    const fence = () => {
      if (input.attempt === undefined) return;
      const record = state.get(`attempt:${issueId}:${input.attempt}`);
      if (!record) fail("NOT_FOUND", "No such attempt on this issue");
      attemptState ??= state.withOwnLease(key(record.key));
      assertHeld(attemptState, record.key);
    };
    fence();
    const files = laneFiles(services);
    const bound = services as {
      process?: ProcessService;
      environment?: EnvironmentService;
      crypto?: CryptoService;
      captureDefaultLane?: (snapshot: DefaultLaneSnapshot) => void;
    };
    if (!bound.process || !bound.environment || !bound.crypto)
      fail(
        "UNAVAILABLE",
        "Starting a lane requires process, environment and crypto services",
      );
    const windows = bound.environment.platform === "win32";
    const pathKey = (path: string) =>
      windows ? slash(path).toLowerCase() : slash(path);
    const relativeBrief = briefPath(files, input.brief, windows);
    const brief = files.read(relativeBrief, 262144);
    if (brief === undefined)
      fail("INPUT_INVALID", `Brief file does not exist: ${input.brief}`);
    const problems = briefProblems(brief);
    if (problems.length) fail("INPUT_INVALID", problems.join("; "));
    const executor = bound.process;
    const env = bound.environment.select(START_ENV);
    const git = executor.resolve("git", env);
    if (git.kind !== "resolved")
      fail("UNAVAILABLE", `${git.reason} ${git.remedy}`);
    const clock = laneClock(services);
    const run = async (args: string[], optional = false): Promise<string> => {
      const remaining = deadline - clock();
      if (remaining <= 0)
        fail("INVOCATION_TIMEOUT", "Lane start deadline expired");
      const result = await executor.run(git, args, {
        cwd: files.root,
        env,
        signal,
        timeoutMs: Math.min(60000, remaining),
        maxOutputBytes: 262144,
      });
      if (result.timedOut || result.truncated)
        fail("UNAVAILABLE", "Git timed out or exceeded the lane output limit");
      if (result.exitCode !== 0) {
        if (optional) return "";
        fail(
          "INPUT_CONFLICT",
          `git ${gitStep(args)} failed: ${result.stderr.trim().split(/\r?\n/)[0] || "no diagnostic"}`,
        );
      }
      return result.stdout.trim();
    };
    if (
      input.branch.startsWith("-") ||
      !(await run(["check-ref-format", "--branch", input.branch], true))
    )
      fail("INPUT_INVALID", "Invalid lane branch name");
    const laneConfig = (config as WorkConfig | undefined)?.lanes;
    let observedDefault: string | undefined;
    const remoteHead = await laneMainBranch(config, async () => {
      observedDefault = await run(
        ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
        true,
      );
      return observedDefault;
    });
    const trackingRef = `refs/remotes/origin/${remoteHead}` as const;
    const baseId = bound.crypto.randomUUID();
    await sweepPrivateRefs(
      executor,
      git,
      files.root,
      env,
      clock(),
      files,
      baseId,
    );
    const baseLock = files.lock([privateRefLock(baseId)], {
        recoverDeadOwner: true,
      }),
      baseRef = privateRefName("lane-base", baseId, clock());
    let fetched: string | undefined;
    let base: string;
    try {
      await run([
        "fetch",
        "origin",
        "+refs/heads/" + remoteHead + ":" + baseRef,
        ...PRIVATE_FETCH_FLAGS,
      ]);
      if (
        observedDefault === trackingRef &&
        input.attempt === undefined &&
        bound.captureDefaultLane
      ) {
        const [raw, peeled] = (
          await run(["rev-parse", baseRef, baseRef + "^{commit}"])
        ).split(/\r?\n/);
        if (!isCommit(peeled))
          fail("INPUT_CONFLICT", "Git did not resolve a lane base commit");
        fetched = raw;
        base = peeled;
      } else {
        base = await run(["rev-parse", "--verify", baseRef + "^{commit}"]);
      }
    } finally {
      await dropPrivateRefs(executor, git, files.root, env, [baseRef]);
      releaseRefLock(baseLock);
    }
    const lock = acquireRegistry(files, input.attempt ? "attempt" : "start");
    try {
      fence();
      const saved = laneRegistry(files);
      const trees = (await run(["worktree", "list", "--porcelain", "-z"]))
        .split("\0\0")
        .map((record) => {
          const fields = record.split("\0");
          return {
            path: porcelain(fields, "worktree") ?? "",
            branch: porcelain(fields, "branch") ?? "",
          };
        });
      const lanes: Lane[] = [];
      for (const lane of saved.lanes) {
        if (lane.attempt !== undefined) {
          lanes.push(lane);
          continue;
        }
        if (
          trees.some((tree) => pathKey(tree.path) === pathKey(lane.worktree)) &&
          (await run(
            ["-C", lane.worktree, "rev-parse", "--is-inside-work-tree"],
            true,
          )) === "true"
        )
          lanes.push(lane);
      }
      const exclude = files.read("info/exclude", 262144, "common") ?? null;
      if (!exclude?.split(/\r?\n/).includes(".worktrees/"))
        files.write("info/exclude", `${exclude ?? ""}\n.worktrees/\n`, {
          area: "common",
          expected: exclude,
        });
      const laneId = laneKey(issueId, input.attempt);
      const existing = findLane(lanes, laneId);
      const worktree = `${slash(trees[0]!.path)}/.worktrees/${issue.id}${input.attempt === undefined ? "" : `-${input.attempt}`}`;
      const target = pathKey(files.canonicalDirectory(worktree));
      if (
        saved.lanes.some((lane) => {
          if (laneIdentity(lane) === laneId) return false;
          try {
            return pathKey(files.canonicalDirectory(lane.worktree)) === target;
          } catch {
            return pathKey(lane.worktree) === pathKey(worktree);
          }
        })
      )
        fail("INPUT_CONFLICT", "Worktree path is recorded for another lane");
      const briefFile = `${slash(files.root)}/${relativeBrief}`;
      if (existing) {
        if (
          trees.find(
            (tree) => pathKey(tree.path) === pathKey(existing.worktree),
          )?.branch !== `refs/heads/${input.branch}` ||
          existing.branch !== input.branch ||
          pathKey(existing.brief) !== pathKey(briefFile)
        )
          fail(
            "INPUT_CONFLICT",
            `Issue ${issue.id} already has a different lane`,
          );
        return {
          ...existing,
          issue: issue.id,
          ...(issue.lease ? { lease: issue.lease } : {}),
        };
      }
      if (
        (await activeAttemptLanes(services, lanes, signal, deadline)).filter(
          (lane) => holdsSlot(state, lane),
        ).length >= (laneConfig?.max ?? 3)
      )
        fail(
          "LIMIT_REACHED",
          `Active lane cap ${laneConfig?.max ?? 3} reached; finish a lane first`,
        );
      const adopted = trees.find(
        (tree) => pathKey(tree.path) === pathKey(worktree),
      );
      if (adopted && adopted.branch !== `refs/heads/${input.branch}`)
        fail(
          "INPUT_CONFLICT",
          `Worktree ${worktree} belongs to a different branch`,
        );
      if (!adopted) {
        if (!files.reserveLane)
          fail("UNAVAILABLE", "Lane creation unavailable");
        const folder = files.reserveLane(
          worktree,
          `${slash(trees[0]!.path)}/.worktrees`,
        );
        const ref = "refs/heads/" + input.branch;
        let created = false;
        try {
          await run(["branch", "--no-track", input.branch, base]);
          created = true;
          await run(["worktree", "add", worktree, input.branch]);
        } catch (error) {
          if (
            created &&
            folder.owned() &&
            (await run(["-C", worktree, "symbolic-ref", "HEAD"], true)) ===
              ref &&
            (await run(["-C", worktree, "rev-parse", "HEAD"], true)) === base &&
            folder.owned()
          )
            await run(["worktree", "remove", worktree]);
          if (created) await run(["update-ref", "--no-deref", "-d", ref, base]);
          folder.abandon();
          throw error;
        }
      }
      const lane: Lane = {
        issue: issue.id,
        issueId,
        ...(input.attempt === undefined ? {} : { attempt: input.attempt }),
        worktree,
        branch: input.branch,
        brief: briefFile,
        base: adopted ? await run(["-C", worktree, "rev-parse", "HEAD"]) : base,
      };
      fence();
      try {
        files.write(
          registryPath,
          `${JSON.stringify([...lanes, lane], null, 2)}\n`,
          { area: "common", expected: saved.text },
        );
      } catch {
        fail(
          "INPUT_CONFLICT",
          `Worktree preserved at ${worktree}; registry publication failed. Rerun ${input.attempt === undefined ? "lane.start" : "lane.attempt"} with the same arguments to adopt it`,
        );
      }
      const result = {
        ...lane,
        ...(issue.lease ? { lease: issue.lease } : {}),
      };
      if (!adopted && fetched === base) {
        try {
          bound.captureDefaultLane?.(
            Object.freeze({ trackingRef, commit: base }),
          );
        } catch {
          return result;
        }
      }
      return result;
    } finally {
      lock.release();
    }
  },

  "lane.release": async (call) => {
    const { input, services, config, signal, deadline } = call;
    if ("worktree" in input) return cleanup.run({ ...call, input });
    const boundState = client(services),
      frozen = freezeRead(boundState),
      state = pinned(boundState, frozen),
      ids = idsFor(state, config),
      id = ids.stored(input.id),
      laneId = laneKey(id, input.attempt),
      files = laneFiles(services);
    const bound = services as {
      process?: ProcessService;
      environment?: EnvironmentService;
    };
    if (!bound.process || !bound.environment)
      fail("UNAVAILABLE", "Lane release needs process and environment");
    const executor = bound.process,
      env = bound.environment.select(RELEASE_ENV),
      git = executor.resolve("git", env),
      clock = laneClock(services);
    const cleanupBudget = executor.cleanupBudgetMs;
    if (
      typeof cleanupBudget !== "number" ||
      !Number.isSafeInteger(cleanupBudget) ||
      cleanupBudget < 0
    )
      fail("UNAVAILABLE", "Lane release needs the process cleanup budget");
    if (git.kind !== "resolved")
      fail("UNAVAILABLE", `${git.reason} ${git.remedy}`);
    const callerCwd = executor.cwd;
    if (
      typeof callerCwd !== "string" ||
      !/^(?:\/|[a-z]:\/)/i.test(slash(callerCwd))
    )
      fail(
        "INPUT_CONFLICT",
        "Lane release cannot see the caller's folder; run it from another folder outside the lane worktree",
      );
    const lock = acquireRegistry(files, "release");
    let runLock: LaneLock | undefined;
    let reservation: StateRecord | undefined;
    let removalStopped = true;
    try {
      const saved = laneRegistry(files),
        lane = findLane(saved.lanes, laneId);
      if (!lane) fail("NOT_FOUND", `No recorded lane for ${input.id}`);
      const eligible = () => {
        if (input.attempt !== undefined) {
          const attemptId = `attempt:${id}:${input.attempt}`;
          if (!state.get(attemptId))
            fail("NOT_FOUND", "No such attempt on this issue");
          if (
            live(state, attemptId) ||
            closeJournal(files, id, lane, input.attempt).value
          )
            fail(
              "INPUT_CONFLICT",
              "Release requires an attempt without a live lease or pending close",
            );
          return;
        }
        const issue = stored(get(state, id, input.id));
        if (
          issue.status !== "closed" ||
          issue.receipt ||
          live(state, id) ||
          closeJournal(files, id, lane).value ||
          state.list(`landing:${id}:`).length
        )
          fail(
            "INPUT_CONFLICT",
            "Release requires a closed issue without a merge receipt, pending close or live lease",
          );
      };
      eligible();
      const reserved = reserveCleanup(
        state,
        id,
        get(state, id),
        deadline,
        cleanupBudget,
      );
      reservation = reserved.reservation;
      const { expiresAt } = reserved;
      (
        boundState as LeaseStateClient & {
          finalizeDelete(
            key: string,
            revision: number,
            options: { readSet: readonly PinnedRead[] },
          ): void;
        }
      ).finalizeDelete(reservation.key, reservation.revision, {
        readSet: [frozen],
      });

      const busy = heldRunLock(files, new Set([input.id, lane.issue, id]));
      if (busy) fail("INPUT_CONFLICT", `Lane run lock is held: ${busy}`);
      runLock = files.lock([`forge-lane-${lane.issue}.lock`], {
        recoverDeadOwner: true,
      });
      const run = async (
        args: string[],
        cwd = files.root,
        leaveDirectory?: string,
        maxOutputBytes = 262144,
        overflow?: string,
      ) => {
        eligible();
        const remaining = deadline - clock();
        if (remaining <= 0)
          fail("INVOCATION_TIMEOUT", "Lane release deadline expired");
        const removing = args[0] === "worktree" && args[1] === "remove";
        if (removing) removalStopped = false;
        const result = await executor.run(git, args, {
          cwd,
          env,
          signal,
          timeoutMs: Math.min(20000, remaining),
          maxOutputBytes,
          // Keep the full text up to the cap, and ask for proof that the pipes finished draining.
          capture: { headBytes: maxOutputBytes, tailBytes: 0 },
          ...(leaveDirectory ? { leaveDirectory } : {}),
        });
        if (removing) {
          removalStopped = result.supervision?.confirmed !== false;
          if (!removalStopped)
            fail(
              "UNAVAILABLE",
              `Git termination was not confirmed; the cleanup reservation expires at ${expiresAt}. Wait until then and retry; no repair is needed`,
            );
        }
        eligible();
        const unavailable = () =>
          fail(
            "UNAVAILABLE",
            "Git timed out or exceeded the lane output limit",
          );
        // Name the cause in order: a timeout, then unfinished pipes, then a real overflow.
        if (result.timedOut) unavailable();
        // A clean exit can still hide unread output; only complete streams may be parsed.
        if (
          !result.outputEvidence?.stdout.complete ||
          !result.outputEvidence.stderr.complete
        )
          fail(
            "INPUT_CONFLICT",
            "Git output was incomplete; inspect the lane before releasing",
          );
        // Truncated output is never parsed; a call with an overflow message refuses with it.
        if (result.truncated) {
          if (overflow) fail("INPUT_CONFLICT", overflow);
          fail("UNAVAILABLE", "Git exceeded the lane output limit");
        }
        if (result.exitCode !== 0)
          fail(
            "INPUT_CONFLICT",
            `git ${args[0]} failed; inspect the lane before releasing`,
          );
        return result.stdout.trim();
      };
      const windows = bound.environment.platform === "win32";
      const pathKey = (path: string) => {
        const normalized = slash(path).replace(/\/+$/, "");
        return windows ? normalized.toLowerCase() : normalized;
      };
      const within = (candidate: string, base: string) => {
        const c = pathKey(candidate),
          b = pathKey(base);
        return c === b || c.startsWith(`${b}/`);
      };
      const absolute = (path: string) => /^(?:\/|[a-z]:\/)/i.test(slash(path));
      if (
        !absolute(lane.worktree) ||
        /\p{Cc}/u.test(lane.worktree) ||
        slash(lane.worktree).split("/").includes("..")
      )
        fail(
          "INPUT_CONFLICT",
          "Lane worktree must be an absolute path without traversal",
        );
      const trees = (await run(["worktree", "list", "--porcelain", "-z"]))
        .split("\0\0")
        .filter(Boolean)
        .map((row) => {
          const fields = row.split("\0");
          return {
            path: porcelain(fields, "worktree") ?? "",
            prunable: fields.some((field) => field.startsWith("prunable ")),
            branch: porcelain(fields, "branch"),
          };
        });
      if (!trees[0] || !absolute(trees[0].path))
        fail("INPUT_CONFLICT", "Main checkout is unavailable");
      const checkout = await run(
        ["rev-parse", "--path-format=absolute", "--show-toplevel"],
        trees[0].path,
      );
      const probeGit = async (args: string[], cwd: string) => {
        const remaining = deadline - clock();
        if (remaining <= 0)
          fail("INVOCATION_TIMEOUT", "Lane release deadline expired");
        return executor.run(git, args, {
          cwd,
          env,
          signal,
          timeoutMs: Math.min(20000, remaining),
          maxOutputBytes: 262144,
          capture: { headBytes: 262144, tailBytes: 0 },
        });
      };
      const resolveCaller = async (): Promise<string | undefined> => {
        const probed = await probeGit(
          [
            "rev-parse",
            "--path-format=absolute",
            "--show-toplevel",
            "--show-prefix",
          ],
          callerCwd,
        );
        const unclear = (): never =>
          fail(
            "INPUT_CONFLICT",
            "Lane release cannot tell which folder it was called from; run it from the main checkout",
          );
        if (
          probed.timedOut ||
          probed.truncated ||
          !probed.outputEvidence?.stdout.complete
        )
          return unclear();
        if (probed.exitCode !== 0) return undefined;
        const [top, prefix = ""] = probed.stdout.trim().split(/\r?\n/);
        if (!top || !absolute(top)) return unclear();
        const cleanPrefix = slash(prefix).replace(/^\/+|\/+$/g, "");
        return cleanPrefix ? `${slash(top)}/${cleanPrefix}` : top;
      };
      const assertOutside = async (target: string) => {
        const refuseInside = (): never =>
          fail(
            "INPUT_CONFLICT",
            `Lane release cannot run from inside ${laneWorktreePath(target)}; run it from the main checkout`,
            {
              repair: `Run forge lane release ${input.id} from the main checkout`,
            },
          );
        if (
          within(callerCwd, target) ||
          within(callerCwd, lane.worktree) ||
          (files.roots?.project &&
            (within(files.roots.project, target) ||
              within(files.roots.project, lane.worktree)))
        )
          refuseInside();
        if (pathKey(callerCwd) !== pathKey(checkout)) {
          const resolved = await resolveCaller();
          if (
            resolved &&
            (within(resolved, target) || within(resolved, lane.worktree))
          )
            refuseInside();
        }
      };
      await assertOutside(lane.worktree);
      const listed = trees.find(
        (tree) => pathKey(tree.path) === pathKey(lane.worktree),
      );
      if (input.attempt === undefined && (!listed || listed.prunable)) {
        const lanesRoot = `${slash(checkout)}/.worktrees`;
        if (!pathKey(lane.worktree).startsWith(`${pathKey(lanesRoot)}/`))
          fail(
            "INPUT_CONFLICT",
            "Lane worktree must match its registered branch strictly inside the main checkout's .worktrees directory",
          );
        const probed = await probeGit(
          [
            "-C",
            lane.worktree,
            "rev-parse",
            "--path-format=absolute",
            "--show-toplevel",
            "--show-prefix",
          ],
          checkout,
        );
        const [top, prefix = ""] = probed.stdout.trim().split(/\r?\n/);
        if (
          probed.exitCode === 0 &&
          !probed.timedOut &&
          !probed.truncated &&
          probed.outputEvidence?.stdout.complete &&
          top &&
          absolute(top) &&
          !prefix.trim() &&
          !pathKey(top).startsWith(`${pathKey(lanesRoot)}/`)
        )
          fail(
            "INPUT_CONFLICT",
            "Lane worktree must match its registered branch strictly inside the main checkout's .worktrees directory",
          );
        const lanePath = laneWorktreePath(lane.worktree);
        if (
          trees.some(
            (tree) =>
              tree.branch === `refs/heads/${lane.branch}` &&
              !tree.prunable &&
              pathKey(tree.path) !== pathKey(lane.worktree) &&
              pathKey(tree.path) !== pathKey(checkout),
          )
        )
          fail(
            "INPUT_CONFLICT",
            `Lane branch ${lane.branch} is checked out in another folder, not ${lanePath}; move that worktree back or remove it, then retry`,
          );
        const laneFolder = () => {
          try {
            return files.lane(lane.worktree, lanesRoot);
          } catch (error) {
            const detail =
              error instanceof Error ? error.message : String(error);
            return fail(
              "INPUT_CONFLICT",
              `Cannot read lane directory ${lanePath}: ${redactLanePathText(detail, lane.worktree, checkout, windows)}`,
            );
          }
        };
        const found = laneFolder();
        if (found === "worktree")
          fail(
            "INPUT_CONFLICT",
            `Lane directory ${lanePath} is still a worktree root; inspect the lane before releasing`,
          );
        if (found === "leftover")
          fail(
            "INPUT_CONFLICT",
            `Lane directory ${lanePath} is not proven empty; remove its contents yourself, then retry`,
          );
        const kept = await probeGit(
          [
            "rev-parse",
            "--verify",
            "--quiet",
            `refs/heads/${lane.branch}^{commit}`,
          ],
          checkout,
        );
        if (
          kept.exitCode !== 0 ||
          kept.timedOut ||
          kept.truncated ||
          !kept.outputEvidence?.stdout.complete ||
          !isCommit(kept.stdout.trim())
        )
          fail(
            "INPUT_CONFLICT",
            `Lane branch ${lane.branch} was not found, so its commits are not proven kept; restore it before releasing ${lanePath}`,
          );
        if (listed) {
          if (listed.branch !== `refs/heads/${lane.branch}`)
            fail(
              "INPUT_CONFLICT",
              `Git still lists ${lanePath} on another branch; inspect the lane before releasing`,
            );
          if (found === "empty")
            fail(
              "INPUT_CONFLICT",
              `Git still lists ${lanePath}; delete that empty folder, then retry`,
            );
          await run(["worktree", "remove", listed.path], checkout);
        }
        const left = laneFolder();
        if (left !== "missing" && left !== "empty")
          fail(
            "INPUT_CONFLICT",
            `Lane directory ${lanePath} changed during the release; inspect it, then retry`,
          );
        eligible();
        dropLane(files, saved, laneId);
        return {
          issue: issueView(state, ids, id).id,
          removed: true,
          keptBranch: lane.branch,
        };
      }
      if (
        input.attempt !== undefined &&
        !trees.some(
          (tree) =>
            pathKey(tree.path) === pathKey(lane.worktree) && !tree.prunable,
        )
      ) {
        if (
          !pathKey(lane.worktree).startsWith(`${pathKey(checkout)}/.worktrees/`)
        )
          fail(
            "INPUT_CONFLICT",
            "Attempt worktree must be inside the main checkout's .worktrees directory",
          );
        const relative = slash(lane.worktree).slice(slash(checkout).length + 1);
        if (
          await run(
            [
              "status",
              "--porcelain",
              "--untracked-files=all",
              "--ignored",
              "--",
              relative,
            ],
            checkout,
          )
        )
          fail(
            "INPUT_CONFLICT",
            "Preserve remaining attempt files before releasing the lane",
          );
        eligible();
        dropLane(files, saved, laneId);
        return {
          issue: issueView(state, ids, id).id,
          removed: true,
          keptBranch: lane.branch,
        };
      }
      // Absolute path output resolves symlinks; a nonempty prefix would name a subdirectory.
      const worktree = await run(
        [
          "-C",
          lane.worktree,
          "rev-parse",
          "--path-format=absolute",
          "--show-toplevel",
          "--show-prefix",
        ],
        checkout,
      );
      if (
        !absolute(checkout) ||
        !absolute(worktree) ||
        /[\r\n]/.test(checkout + worktree) ||
        !pathKey(worktree).startsWith(`${pathKey(checkout)}/.worktrees/`) ||
        !trees.some(
          (tree) =>
            pathKey(tree.path) === pathKey(worktree) &&
            tree.branch === `refs/heads/${lane.branch}`,
        )
      )
        fail(
          "INPUT_CONFLICT",
          "Lane worktree must match its registered branch strictly inside the main checkout's .worktrees directory",
        );
      await assertOutside(worktree);
      if (
        (await run(
          ["-C", worktree, "rev-parse", "--is-inside-work-tree"],
          checkout,
        )) !== "true"
      )
        fail("INPUT_CONFLICT", "Lane checkout is unavailable");
      if (
        hiddenIndexPaths(
          await run(
            ["ls-files", "-v", "-z"],
            worktree,
            undefined,
            RELEASE_INDEX_OUTPUT_BYTES,
            "Too many tracked files to verify flags; release the lane by hand",
          ),
        ).length
      )
        fail(
          "INPUT_CONFLICT",
          "Clear assume-unchanged or skip-worktree flags before releasing the lane",
        );
      if (
        await run(
          ["status", "--porcelain", "--untracked-files=all", "--ignored"],
          worktree,
        )
      )
        fail(
          "INPUT_CONFLICT",
          "Preserve dirty, untracked or ignored work before releasing the lane",
        );
      await run(["worktree", "remove", worktree], checkout, worktree);
      eligible();
      dropLane(files, saved, laneId);
      return {
        issue: issueView(state, ids, id).id,
        removed: true,
        keptBranch: lane.branch,
      };
    } finally {
      try {
        if (reservation && removalStopped)
          persist(
            state,
            reservation.key,
            { expiresAt: stamp(state) },
            reservation.revision,
          );
      } finally {
        releaseLocks(runLock, lock);
      }
    }
  },
} satisfies Partial<Operations<WorkOperations>>;
const cleanup = {
  async run(call: HandlerCall<CloseLaneInput | WorktreeRelease>) {
    const LANE_DISCARD_RESERVE_MS = 45_000;
    const { input, services, config, signal, deadline } = call;
    const files = laneFiles(services),
      bound = services as {
        process?: ProcessService;
        environment?: EnvironmentService;
        crypto?: CryptoService;
      };
    if (!bound.process || !bound.environment)
      fail("UNAVAILABLE", "Lane close needs process and environment");
    const executor = bound.process,
      env = {
        ...bound.environment.select(CLOSE_ENV),
        ...("setAside" in input && input.setAside
          ? { GIT_OPTIONAL_LOCKS: "0" }
          : {}),
      };
    const git = executor.resolve("git", env),
      gh = executor.resolve("gh", env);
    if (git.kind !== "resolved")
      fail("UNAVAILABLE", `${git.reason} ${git.remedy}`);
    if (!("noPr" in input && input.noPr) && gh.kind !== "resolved")
      fail("UNAVAILABLE", "Install gh and put it on PATH");
    const windows = bound.environment.platform === "win32",
      pathKey = (path: string) => {
        const normalized = slash(path).replace(/\/+$/, "");
        return windows ? normalized.toLowerCase() : normalized;
      };
    let next: string[][] = [];
    let checkout = files.root;
    let diagnosticPath = "worktree" in input ? input.worktree : "";
    let redactDiagnostic = (text: string) =>
      redactLanePathText(text, diagnosticPath, checkout, windows);
    let releaseReservation: (() => void) | undefined;
    let removalStopped = true;
    let reservedUntil = "";
    const observedNext = () =>
      next.map((command) =>
        command[0] === "forge" &&
        command[1] === "lane" &&
        command[2] === "close"
          ? command.map((argument, index) =>
              command[index - 1] === "--receipt"
                ? "<receipt>"
                : command[index - 1] === "--dropped"
                  ? "<dropped>"
                  : argument,
            )
          : command.map((argument) => redactDiagnostic(argument)),
      );
    const refuse = (code: string, message: string): never => {
      const commands = observedNext(),
        observed = {
          next: commands,
          ...(commands.some((command) =>
            command.some(
              (argument) =>
                argument === "<receipt>" || argument === "<dropped>",
            ),
          )
            ? { note: CLOSE_JOURNAL_VALUE_NOTE }
            : {}),
        };
      try {
        if ("worktree" in input) {
          const normalized = slash(diagnosticPath).replace(/\/+$/, "");
          const label = pathKey(normalized).startsWith(
            pathKey(checkout) + "/.worktrees/",
          )
            ? normalized.slice(checkout.length + 1)
            : normalized.split("/").pop() || "[lane path]";
          message = `${label}: ${redactDiagnostic(message)}`;
        }
        fail(code, message, { observed });
      } catch (error) {
        const failure = error as { error?: Record<string, unknown> };
        if (failure.error) failure.error.observed = observed;
        throw error;
      }
    };
    const clock = laneClock(services);
    const execute = async (
      args: string[],
      cwd = checkout,
      github = false,
      removing?: string,
      capture = false,
      stdin?: string,
      maxOutputBytes = MERGE_FILE_OUTPUT_LIMIT,
      index?: string,
      offline = false,
    ) => {
      const remaining = deadline - clock();
      if (remaining <= 0)
        refuse("INVOCATION_TIMEOUT", "Lane close deadline expired");
      const executable = github ? gh : git;
      if (executable.kind !== "resolved")
        return refuse("UNAVAILABLE", "Install gh and put it on PATH");
      if (removing) removalStopped = false;
      const result = await executor.run(executable, args, {
        cwd,
        env: index
          ? { ...env, GIT_INDEX_FILE: index }
          : offline
            ? { ...env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" }
            : capture
              ? { ...env, GIT_NO_LAZY_FETCH: "1" }
              : env,
        signal,
        timeoutMs: Math.min(20000, remaining),
        maxOutputBytes,
        ...(capture
          ? { capture: { headBytes: maxOutputBytes, tailBytes: 0 } }
          : {}),
        ...(stdin === undefined ? {} : { stdin }),
        ...(removing ? { leaveDirectory: removing } : {}),
        sensitive: true,
      });
      if (removing) {
        removalStopped = result.supervision?.confirmed !== false;
        if (!removalStopped && releaseReservation)
          refuse(
            "UNAVAILABLE",
            `Git termination was not confirmed; the cleanup reservation expires at ${reservedUntil}. Wait until then and retry; no repair is needed`,
          );
      }
      if (!capture && (result.truncated || (result.timedOut && !removing)))
        refuse(
          "UNAVAILABLE",
          "Lane command timed out or exceeded output limit",
        );
      return result;
    };
    const run = async (
      args: string[],
      cwd = checkout,
      github = false,
      optional = false,
      maxOutputBytes = MERGE_FILE_OUTPUT_LIMIT,
      offline = false,
    ) => {
      const result = await execute(
        args,
        cwd,
        github,
        undefined,
        false,
        undefined,
        maxOutputBytes,
        undefined,
        offline,
      );
      if (result.exitCode !== 0) {
        if (optional) return "";
        refuse(
          "INPUT_CONFLICT",
          `${github ? "gh" : "git"} ${args[0]} failed; inspect the command before resuming`,
        );
      }
      return result.stdout.trim();
    };
    let runLock: LaneLock | undefined;
    let forceSubmodule = false;
    const lock = acquireRegistry(files, "close");
    try {
      const saved = laneRegistry(files);
      if ("worktree" in input) {
        const list = async () =>
          (await run(["worktree", "list", "--porcelain", "-z"]))
            .split("\0\0")
            .map((row) => row.split("\0"));
        const trees = await list();
        checkout = porcelain(trees[0]!, "worktree") ?? "";
        const root = slash(checkout) + "/.worktrees";
        const flags = ["rev-parse", "--show-toplevel", "--show-prefix"];
        const probe = await execute(["-C", input.worktree, ...flags]);
        const requested = slash(input.worktree).replace(/^\.\//, "");
        const top = probe.stdout.replace(/(?:\r?\n){2}$/, "");
        const atRoot = probe.exitCode === 0 && !/[\r\n]/.test(top);
        const worktree = atRoot
          ? top
          : requested.startsWith(".worktrees/")
            ? slash(checkout) + "/" + requested
            : requested;
        diagnosticPath = worktree;
        const matches = (fields: string[]) =>
          pathKey(porcelain(fields, "worktree") ?? "") === pathKey(worktree);
        const tree = trees.find(matches);
        if (
          /[\r\n]/.test(worktree) ||
          !checkout ||
          tree === trees[0] ||
          !pathKey(worktree).startsWith(pathKey(root) + "/") ||
          worktree
            .slice(root.length + 1)
            .split("/")
            .some((part) => !part || part === "." || part === "..")
        )
          return refuse("INPUT_CONFLICT", "Worktree outside .worktrees");
        const relative = slash(worktree).slice(checkout.length + 1);
        const repeat = [
          "forge",
          "lane",
          "release",
          "--worktree",
          relative,
          "--pr",
          String(input.pr),
          ...(input.discardIgnored ? ["--discard-ignored"] : []),
        ];
        const incomplete = (registered = true, folder = "missing") => {
          if (!registered && folder !== "missing") {
            next = [];
            return refuse(
              "INPUT_CONFLICT",
              "Git no longer tracks this folder as a worktree. Inspect its contents and save any work, delete the folder yourself, then run the release again.",
            );
          }
          next = [repeat];
          const quoted = /^[a-z0-9_./-]+$/i.test(relative)
            ? relative
            : "'" + relative.replaceAll("'", windows ? "''" : `'"'"'`) + "'";
          const retry = repeat.map((arg) => (arg === relative ? quoted : arg));
          return refuse(
            "INPUT_CONFLICT",
            `Worktree removal incomplete. Retry ${retry.join(" ")}`,
          );
        };
        const found = files.lane(worktree, root);
        const missing = found === "missing" && probe.exitCode !== 0;
        if (!missing && (!tree || !atRoot || found !== "worktree"))
          return incomplete(Boolean(tree), found);
        if (tree?.some((field) => /^locked(?: |$)/.test(field)))
          refuse("INPUT_CONFLICT", "Worktree is locked");
        const ref = tree && porcelain(tree, "branch"),
          head = tree && porcelain(tree, "HEAD");
        if (tree && (!isCommit(head) || !ref?.startsWith("refs/heads/")))
          return refuse("INPUT_CONFLICT", "Expected a local topic branch");
        const name = slash(worktree).split("/").pop()!;
        const state = client(services),
          ids = idsFor(state, config);
        if (
          saved.lanes.some(
            (lane) =>
              pathKey(lane.worktree) === pathKey(worktree) ||
              (ref && lane.branch === ref.slice(11)),
          ) ||
          pendingCloseList(files, ids).some(
            (row) => row.worktree === laneWorktreePath(worktree),
          )
        )
          refuse("INPUT_CONFLICT", "Registered lane or pending close");
        const [, number, attempt] =
          /-(\d+)(?:-(attempt-\d+))?$/.exec(name) ?? [];
        const issue = STORED + number;
        if (number) {
          const budget = executor.cleanupBudgetMs;
          if (
            typeof budget !== "number" ||
            !Number.isSafeInteger(budget) ||
            budget < 0
          )
            return refuse(
              "UNAVAILABLE",
              "Lane release needs the process cleanup budget",
            );
          const guarded = pinFreeze(state);
          const { reservation, expiresAt } = reserveCleanup(
            guarded,
            issue,
            state.get(key(issue)),
            deadline,
            budget,
          );
          reservedUntil = expiresAt;
          releaseReservation = () => {
            persist(
              guarded,
              reservation.key,
              { expiresAt: stamp(guarded) },
              reservation.revision,
            );
          };
        }
        if (
          (number && live(state, issue)) ||
          (attempt && live(state, `attempt:${issue}:${attempt}`)) ||
          heldRunLock(files, number ? [name, issue, ids.shown(issue)] : [name])
        )
          refuse("INPUT_CONFLICT", "Live lease or run lock");
        runLock = files.lock([`forge-lane-${name}.lock`]);
        const pin = await originPin();
        if (!pin)
          return refuse("INPUT_CONFLICT", "Cannot pin origin repository");
        const pr = await viewPull(input.pr, pin);
        const branch = tree ? ref?.slice(11) : pr?.headRefName;
        if (
          !pr ||
          !isCommit(pr.headRefOid) ||
          pr.state !== "MERGED" ||
          (tree && pr.headRefOid !== head) ||
          typeof pr.url !== "string" ||
          repositoryPin(pr.url) !== pin ||
          !pr.url.endsWith("/pull/" + input.pr) ||
          !isCommit(pr.mergeCommit?.oid)
        )
          return refuse(
            "PR_NOT_MERGED",
            `Expected a MERGED origin PR at HEAD; kept ${branch}`,
          );
        if (!branch || typeof branch !== "string")
          return refuse("INPUT_CONFLICT", "Expected a local topic branch");
        const topic = "refs/heads/" + branch;
        if (!tree) {
          await run(["check-ref-format", topic]);
          if (saved.lanes.some((lane) => lane.branch === branch))
            refuse("INPUT_CONFLICT", "Registered lane or pending close");
        }
        await proveMain(pr.baseRefName, pr.mergeCommit.oid);
        const path = laneWorktreePath(worktree);
        if (tree) {
          await verifyFiles(pr.mergeCommit.oid, pr.headRefOid);
          if (!missing)
            await checkClean(worktree, branch, pr.headRefOid, repeat);
          next = [repeat];
          if (
            (
              await execute(
                ["worktree", "remove", worktree],
                checkout,
                false,
                worktree,
              )
            ).exitCode !== 0
          )
            return incomplete(
              (await list()).some(matches),
              files.lane(worktree, root),
            );
        }
        if (!tree) {
          const tip = await execute(["show-ref", "--verify", "--hash", topic]);
          if (tip.exitCode !== 0) {
            const exists = await execute([
              "show-ref",
              "--verify",
              "--quiet",
              topic,
            ]);
            if (exists.exitCode === 1)
              return { worktree: path, removed: false };
            return incomplete();
          }
          if (tip.stdout.trim() !== pr.headRefOid)
            return { worktree: path, removed: false, keptBranch: branch };
          await verifyFiles(pr.mergeCommit.oid, pr.headRefOid);
        }
        const remaining = await list();
        const folder = files.lane(worktree, root);
        if (folder !== "missing" || remaining.some(matches))
          return incomplete(remaining.some(matches), folder);
        const keep =
          /^(main|master)$/.test(branch) ||
          branch !== pr.headRefName ||
          branch === pr.baseRefName ||
          remaining.some((row) => porcelain(row, "branch") === topic) ||
          (
            await execute([
              "update-ref",
              "--no-deref",
              "-d",
              topic,
              pr.headRefOid,
            ])
          ).exitCode !== 0;
        return {
          worktree: path,
          removed: Boolean(tree) || !keep,
          ...(keep ? { keptBranch: branch } : {}),
        };
      }
      const { state, ids, id } = issueTarget(services, config, input.id),
        laneId = laneKey(id, input.attempt);
      let current = issueView(state, ids, id, input.id);
      if (input.dropped !== undefined && !input.dropped.trim())
        fail("INPUT_INVALID", "Supply a nonempty dropped reason");
      const lane = findLane(saved.lanes, laneId);
      const journal = closeJournal(files, id, lane, input.attempt),
        progress = journal.value;
      const recorded = lane?.branch ?? progress?.branch,
        worktree = lane?.worktree ?? progress?.worktree;
      if (typeof recorded !== "string" || typeof worktree !== "string")
        fail("NOT_FOUND", `No recorded lane for ${current.id}`);
      const normalizedWorktree = slash(worktree),
        laneMarker = normalizedWorktree.lastIndexOf("/.worktrees/"),
        lanePath = laneWorktreePath(worktree);
      redactDiagnostic = (text) =>
        redactLanePathText(text, worktree, checkout, windows);
      let branch: string = recorded;
      let receipt = input.receipt ?? "";
      const dropped = input.dropped ?? "",
        hosted = input.hostedEvidence === true,
        keepOpen = !!dropped || !!input.keepOpen;
      if (input.attempt !== undefined) {
        const selection = state.get(`selection:${id}`)?.value as
          { chosen: { attempt: string }[] } | undefined;
        const selected =
          selection?.chosen.some(
            (chosen) => chosen.attempt === input.attempt,
          ) ?? false;
        if (!selection || (dropped ? selected : !selected))
          fail(
            "INPUT_CONFLICT",
            "Only selected attempts can land; only unselected attempts can be dropped",
          );
      }
      const noPr = !!input.noPr;
      const resume = [
        "forge",
        "lane",
        "close",
        current.id,
        ...(input.attempt === undefined ? [] : ["--attempt", input.attempt]),
        ...(noPr ? ["--no-pr"] : ["--pr", String(input.pr)]),
        ...(hosted
          ? ["--hosted-evidence"]
          : dropped
            ? ["--dropped", dropped]
            : ["--receipt", receipt]),
        ...(input.keepOpen ? ["--keep-open"] : []),
        ...(input.discardIgnored ? ["--discard-ignored"] : []),
        ...(input.setAside ? ["--set-aside"] : []),
      ];
      next = [resume];
      if (
        progress &&
        (progress.pr !== input.pr ||
          !!progress.noPr !== noPr ||
          !!progress.hostedEvidence !== hosted ||
          (!hosted && progress.receipt !== receipt) ||
          progress.keepOpen !== keepOpen ||
          !!progress.setAside !== !!input.setAside ||
          (!!progress.discardIgnored && !input.discardIgnored) ||
          (progress.dropped ?? "") !== dropped ||
          progress.worktree !== worktree ||
          typeof progress.head !== "string")
      )
        refuse("INPUT_CONFLICT", "Resume the pending close arguments");
      const lockId =
        lane?.issue ??
        journal.name.replace(/^forge-(?:lane|attempt)-close-|\.json$/g, "");
      const busy = heldRunLock(files, new Set([current.id, lockId, id]));
      if (busy) {
        const name = progress?.closing;
        const hint =
          typeof name === "string" && /^\.closing-[a-f0-9-]{36}$/i.test(name)
            ? " Inspect .worktrees/" + name
            : "";
        refuse("INPUT_CONFLICT", `Lane run lock is held: ${busy}${hint}`);
      }
      runLock = files.lock([`forge-lane-${lockId}.lock`], {
        recoverDeadOwner: true,
      });
      if (laneMarker !== -1 && progress?.cleanup !== "remove-attempted") {
        const lanesRoot = normalizedWorktree.slice(
          0,
          laneMarker + "/.worktrees".length,
        );
        let obstructed = false;
        try {
          obstructed = files.lane(worktree, lanesRoot) === "leftover";
        } catch {
          obstructed = false;
        }
        if (obstructed)
          refuse(
            "INPUT_CONFLICT",
            `Issue ${current.id} is ${current.status}, but the lane directory ${lanePath} is not proven empty; remove its contents yourself, then resume`,
          );
      }
      checkout = (await run(["worktree", "list", "--porcelain", "-z"]))
        .split("\0")[0]!
        .slice(9);
      if (progress?.closing !== undefined) {
        const name = progress.closing;
        if (
          typeof name !== "string" ||
          !/^\.closing-[a-f0-9-]{36}$/i.test(name)
        )
          return refuse(
            "INPUT_CONFLICT",
            "Invalid closing directory in lane journal",
          );
        const lanes = slash(checkout) + "/.worktrees";
        let missing = false;
        try {
          missing = files.lane(lanes + "/" + name, lanes) === "missing";
        } catch {
          missing = false;
        }
        if (!missing)
          refuse(
            "INPUT_CONFLICT",
            "Inspect .worktrees/" +
              name +
              " and git worktree list before resuming the interrupted close.",
          );
      }
      async function originPin() {
        const expanded = await run(
          ["remote", "get-url", "origin"],
          checkout,
          false,
          true,
        );
        const origin = repositoryPin(expanded)
          ? expanded
          : await run(
              ["config", "--get", "remote.origin.url"],
              checkout,
              false,
              true,
            );
        const pin = repositoryPin(origin);
        if (!pin || origin.startsWith("https://")) return pin;
        const host = pin.split("/")[0]!;
        const validHost = /^[a-z0-9_][a-z0-9_.-]*$/i;
        if (!validHost.test(host)) return pin;
        const user = /^(?:ssh:\/\/)?([^/@\s]+)@/.exec(origin.trim())?.[1];
        if (user !== undefined && !validHost.test(user)) return pin;
        const customSsh = await run(
          ["config", "--get", "core.sshCommand"],
          checkout,
          false,
          true,
        );
        if (customSsh !== "") return pin;
        const remaining = deadline - clock();
        if (remaining <= 0) return pin;
        try {
          const ssh = executor.resolve("ssh", env);
          if (ssh.kind !== "resolved") return pin;
          const result = await executor.run(
            ssh,
            ["-G", ...(user === undefined ? [] : ["-l", user]), host],
            {
              cwd: checkout,
              env,
              signal,
              timeoutMs: Math.min(2000, remaining),
              maxOutputBytes: 65536,
              sensitive: true,
            },
          );
          if (result.exitCode !== 0 || result.truncated || result.timedOut)
            return pin;
          const lines = result.stdout
            .split(/\r?\n/)
            .filter((line) => /^hostname\s/i.test(line));
          const resolved = lines.length === 1 ? lines[0]!.slice(8).trim() : "";
          return validHost.test(resolved)
            ? resolved
                .toLowerCase()
                .replace(/^ssh\.github\.com$/, "github.com") +
                pin.slice(host.length)
            : pin;
        } catch {
          return pin;
        }
      }
      const pinnedRepo = hosted
        ? hostedRepo
        : noPr
          ? undefined
          : await originPin();
      const pull = noPr
        ? {
            state: "CLOSED",
            headRefName: branch,
            headRefOid:
              typeof progress?.base === "string"
                ? progress.base
                : (lane?.base ?? ""),
            mergeCommit: null,
            url: "",
          }
        : await viewPull(input.pr!, pinnedRepo);
      async function viewPull(pr: number, pinnedRepo?: string) {
        try {
          return JSON.parse(
            await run(
              [
                "pr",
                "view",
                String(pr),
                ...(pinnedRepo === undefined ? [] : ["--repo", pinnedRepo]),
                "--json",
                "state,headRefName,baseRefName,headRefOid,mergeCommit,url",
              ],
              checkout,
              true,
            ),
          ) as {
            state?: string;
            headRefName?: string;
            baseRefName?: string;
            headRefOid?: string;
            mergeCommit?: { oid?: string } | null;
            url?: string;
          };
        } catch (error) {
          if (error instanceof SyntaxError)
            return refuse("INPUT_CONFLICT", "Invalid PR data");
          throw error;
        }
      }
      const commit = (value: unknown): value is string =>
        typeof value === "string" &&
        /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value);
      // A lane that moved to a new branch delivers its PR from that branch. The
      // checkout (or the pinned close journal on resume) must be on that branch.
      if (
        !noPr &&
        typeof pull.headRefName === "string" &&
        pull.headRefName !== recorded
      ) {
        const switched =
          progress?.branch === pull.headRefName
            ? pull.headRefName
            : await run(
                ["-C", worktree, "symbolic-ref", "--short", "HEAD"],
                checkout,
                false,
                true,
              );
        if (switched === pull.headRefName) branch = switched;
      }
      if (progress && progress.branch !== branch)
        refuse("INPUT_CONFLICT", "Resume the pending close arguments");
      if (noPr && !commit(pull.headRefOid))
        refuse(
          "INPUT_CONFLICT",
          "Lane has no recorded base. Re-record its verified starting commit in forge-lanes.json, or close with --pr instead of --no-pr",
        );
      if (
        !pull ||
        !commit(pull.headRefOid) ||
        (!noPr &&
          (!pull.url ||
            !new RegExp(
              `^https://[^/\\s]+/[^/\\s]+/[^/\\s]+/pull/${input.pr}$`,
            ).test(pull.url))) ||
        pull.headRefName !== branch
      )
        refuse("INPUT_CONFLICT", "PR data or branch mismatch");
      if (hosted && pull.url !== `https://${hostedRepo}/pull/${input.pr}`)
        refuse("HOSTED_EVIDENCE_UNVERIFIED", "Unexpected PR repository");
      const pullRepository =
        typeof pull.url === "string" ? repositoryPin(pull.url) : undefined;
      if (
        !hosted &&
        !noPr &&
        pinnedRepo !== undefined &&
        pullRepository !== pinnedRepo
      )
        refuse(
          "INPUT_CONFLICT",
          `PR repository ${pullRepository ?? "unreadable"} does not match origin repository ${pinnedRepo}`,
        );
      if (
        dropped
          ? pull.state !== "CLOSED" || pull.mergeCommit !== null
          : pull.state !== "MERGED" || !commit(pull.mergeCommit?.oid)
      )
        refuse(
          hosted ? "HOSTED_EVIDENCE_NOT_MERGED" : "PR_NOT_MERGED",
          dropped
            ? "Dropped PR must be CLOSED and unmerged"
            : "PR must be MERGED with a merge commit",
        );
      const mergeCommit = pull.mergeCommit?.oid ?? "",
        ref = `refs/heads/${branch}`;
      const branchRow = (
        await run(["for-each-ref", "--format=%(refname) %(objectname)", ref])
      )
        .split("\n")
        .find((row) => row.startsWith(ref + " "));
      const hasBranch = branchRow !== undefined;
      const observedHead = branchRow?.slice(ref.length + 1) ?? progress?.head;
      if (!commit(observedHead))
        return refuse("INPUT_CONFLICT", "Lane head is unavailable");
      let head = observedHead;
      const fastForward = () => [
        ["git", "-C", worktree, "fetch", "origin", `pull/${input.pr}/head`],
        ["git", "-C", worktree, "merge", "--ff-only", pull.headRefOid!],
        resume,
      ];
      if (hosted && head !== pull.headRefOid) {
        next = fastForward();
        refuse("HOSTED_EVIDENCE_HEAD_MISMATCH", "Lane head is stale");
      }
      if (
        progress &&
        (progress.head !== head ||
          (!dropped && progress.head !== pull.headRefOid) ||
          progress.mergeCommit !== mergeCommit)
      )
        refuse("INPUT_CONFLICT", "PR changed since close began");
      let unreadable = "",
        empty = false;
      const place = () => {
        try {
          const state = files.lane(worktree, `${slash(checkout)}/.worktrees`);
          empty = state === "empty";
          return empty ? "leftover" : state;
        } catch (error) {
          unreadable = error instanceof Error ? error.message : String(error);
          return "unknown";
        }
      };
      const exists = () => place() === "worktree";
      let ignored: string[] = [];
      const prefix =
        "refs/forge/set-aside/" + lanePath.slice(".worktrees/".length) + "/";
      const asideRef =
        typeof progress?.setAside === "string"
          ? progress.setAside
          : prefix + clock();
      if (
        input.setAside &&
        (!asideRef.startsWith(prefix) ||
          !/^\d+$/.test(asideRef.slice(prefix.length)))
      )
        refuse("INPUT_CONFLICT", "Invalid lane recovery ref");
      const emptyTree =
        head.length === 64
          ? "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321"
          : "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
      const attributes = "--attr-source=" + emptyTree;
      let baseline:
        | {
            entries: string;
            stagedPaths: string[];
            added: string;
            raw: string;
            ignored: string;
            staged: string;
            tree: string;
            changed: string;
          }
        | undefined;
      const snapshot = async (folder = worktree) => {
        const git = async (args: string[], index?: string, stdin?: string) => {
          const result = await execute(
            args,
            folder,
            false,
            undefined,
            false,
            stdin,
            RELEASE_INDEX_OUTPUT_BYTES,
            index,
          );
          if (result.exitCode !== 0 || result.stdout.includes("\uFFFD"))
            refuse("INPUT_CONFLICT", "Cannot safely set aside the lane");
          return result.stdout;
        };
        const paths = async (args: string[]) =>
          (await git(args)).split("\0").filter(Boolean);
        const changed = new Set<string>();
        let entries = "";
        for (const row of await paths([
          "ls-files",
          "-v",
          "--stage",
          "--modified",
          "--others",
          "--exclude-standard",
          "-z",
        ])) {
          const value = row.slice(2);
          if (row.startsWith("? ")) changed.add(value);
          else if (row.startsWith("C "))
            changed.add(value.slice(value.indexOf("\t") + 1));
          else if (row.startsWith("H ")) entries += value + "\0";
          else
            refuse(
              "INPUT_CONFLICT",
              "Resolve conflicts and hidden index flags before setting work aside",
            );
        }
        const temp = files.temporaryIndex?.();
        if (!temp) return refuse("UNAVAILABLE", "Temporary index unavailable");
        try {
          const write = async () =>
            (await git(["write-tree"], temp.path)).trim();
          await git(["update-index", "-z", "--index-info"], temp.path, entries);
          const stagedPaths =
            baseline?.stagedPaths ??
            (
              await git(
                ["diff", "--cached", "--no-renames", "--name-only", "-z", head],
                temp.path,
              )
            )
              .split("\0")
              .filter(Boolean);
          for (const path of stagedPaths) changed.add(path);
          const changedPaths = [...changed].sort().join("\0");
          if (
            baseline &&
            (baseline.entries !== entries || baseline.changed !== changedPaths)
          )
            refuse("INPUT_CONFLICT", "Lane changed after saving " + asideRef);
          for (const path of changed)
            if (!files.safeLanePath?.(path))
              refuse(
                "INPUT_CONFLICT",
                "Refusing to set aside a sensitive or unsafe path",
              );
          const applied = !changed.size
            ? ""
            : await git(
                [attributes, "check-attr", "-z", "--stdin", "--all"],
                undefined,
                [...changed].map((path) => path + "\0").join(""),
              );
          const conversion =
            /^(working-tree-encoding|text|eol|crlf|ident|filter)$/;
          if (
            applied
              .split("\0")
              .some((key, i) => i % 3 === 1 && conversion.test(key))
          )
            refuse(
              "INPUT_CONFLICT",
              "External Git attributes could change restored lane bytes",
            );
          const ignoredPaths = await paths([
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "-z",
          ]);
          const ignoredCount = ignoredPaths.length;
          const ignored = ignoredPaths.join("\0");
          if (baseline && baseline.ignored !== ignored)
            refuse("INPUT_CONFLICT", "Ignored paths changed during close");
          if (/(?:^|\0)160000 | [123]\t/.test(entries))
            refuse(
              "INPUT_CONFLICT",
              "Resolve conflicts and submodules before setting work aside",
            );
          const tracked = entries
            .replaceAll(/(?:^|\0)[^\t]*\t/g, "\0")
            .slice(1);
          const args = ["check-attr", "-z", "--stdin", "working-tree-encoding"];
          const cells = (
            !tracked
              ? ""
              : await git([...args, "filter", "ident"], undefined, tracked)
          ).split("\0");
          const bad = cells.find(
            (f, i) =>
              !(i % 3) &&
              f &&
              !changed.has(f) &&
              !/^(unset|unspecified)$/.test(cells[i + 2] ?? ""),
          );
          if (bad)
            refuse(
              "INPUT_CONFLICT",
              `Save lane work with converted file ${bad} by hand`,
            );
          const staged = baseline?.staged ?? (await write());
          await git(["add", "-A", "--", "."], temp.path);
          const added = await git(["ls-files", "--stage", "-z"], temp.path);
          if (baseline && baseline.added !== added)
            refuse("INPUT_CONFLICT", "Lane changed after saving " + asideRef);
          const rows = added.split("\0");
          if (!baseline) {
            const unchanged = (list: string[]) =>
              list
                .filter((row) => !changed.has(row.slice(row.indexOf("\t") + 1)))
                .join("\0");
            if (unchanged(entries.split("\0")) !== unchanged(rows))
              refuse("INPUT_CONFLICT", "Lane changed during capture");
          }
          let rawRows = "";
          const batch: { row: string; path: string }[] = [];
          let length = 0;
          const flush = async () => {
            if (!batch.length) return;
            const hashes = (
              await git([
                "hash-object",
                "-w",
                "--no-filters",
                "--",
                ...batch.map(({ path }) => path),
              ])
            )
              .trim()
              .split(/\r?\n/);
            if (hashes.length !== batch.length)
              refuse("INPUT_CONFLICT", "Cannot safely set aside the lane");
            let updates = "";
            for (const [i, { row, path }] of batch.entries()) {
              const raw = hashes[i];
              if (!raw || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(raw))
                refuse("INPUT_CONFLICT", "Cannot safely set aside the lane");
              if (!row.includes(" " + raw + " "))
                updates += row.slice(0, 6) + " " + raw + "\t" + path + "\0";
            }
            rawRows += updates;
            if (updates && !baseline)
              await git(
                ["update-index", "-z", "--index-info"],
                temp.path,
                updates,
              );
            batch.length = 0;
            length = 0;
          };
          for (const row of rows) {
            const path = row.slice(row.indexOf("\t") + 1);
            if (row.startsWith("160000 "))
              refuse("INPUT_CONFLICT", "Nested repository cannot be set aside");
            if (!changed.has(path) || row.startsWith("120000 ")) continue;
            if (length + path.length > 8192) await flush();
            batch.push({ row, path });
            length += path.length + 3;
          }
          await flush();
          if (baseline && baseline.raw !== rawRows)
            refuse("INPUT_CONFLICT", "Lane changed after saving " + asideRef);
          const tree = baseline?.tree ?? (await write());
          baseline ??= {
            entries,
            stagedPaths,
            added,
            raw: rawRows,
            ignored,
            staged,
            tree,
            changed: changedPaths,
          };
          return { staged, tree, ignoredCount };
        } finally {
          temp.release();
        }
      };
      let captured: Awaited<ReturnType<typeof snapshot>> | undefined;
      const verifyAside = async (folder = worktree) => {
        const latest = await snapshot(folder);
        const proof = await run(
          [
            "rev-parse",
            asideRef + "^{tree}",
            asideRef + "^1^{tree}",
            asideRef + "~2",
          ],
          folder,
        );
        if (
          proof.split(/\r?\n/).join(" ") !==
            [latest.tree, latest.staged, head].join(" ") ||
          (captured && canonical(captured) !== canonical(latest))
        )
          refuse("INPUT_CONFLICT", "Lane changed after saving " + asideRef);
        captured = latest;
      };
      const clean = async () => {
        const saving =
          !!input.setAside && (!!dropped || head === pull.headRefOid);
        ignored = await checkClean(
          worktree,
          branch,
          head,
          resume,
          saving,
          saving ? ignored : undefined,
        );
        if (!saving) return;
        if (!captured && !progress) {
          captured = await snapshot();
          const commit = (tree: string, parent: string) =>
            run(
              ["commit-tree", tree, "-p", parent, "-m", "Set aside lane work"],
              worktree,
            );
          const staged = await commit(captured.staged, head);
          const saved = await commit(captured.tree, staged);
          await run(
            ["update-ref", "--no-deref", asideRef, saved, ""],
            worktree,
          );
        }
        await verifyAside();
      };
      async function checkClean(
        worktree: string,
        branch: string,
        head: string,
        resume: string[],
        snapshotFollows = false,
        previousIgnored?: string[],
      ) {
        const discardable = (config as WorkConfig | undefined)?.lanes
          ?.discardIgnored ?? ["node_modules/", "dist/"];

        const [tip, symbolic, modules] = (
          await run(
            [
              "rev-parse",
              "HEAD",
              "--symbolic-full-name",
              "HEAD",
              "--git-path",
              "modules",
            ],
            worktree,
          )
        ).split(/\r?\n/);
        if (tip !== head || symbolic !== "refs/heads/" + branch)
          refuse("INPUT_CONFLICT", "Checkout is not at the lane head");
        const storage = slash(modules ?? "").match(
          /(?:^|\/)(worktrees\/[^/]+\/modules)$/,
        )?.[1];
        const retained =
          !("worktree" in input) && storage && files.inspect(storage, "common")
            ? storage
            : undefined;
        const skip = retained ? ["--ignore-submodules=dirty"] : [];
        const aside = "setAside" in input && input.setAside;
        const dirty =
          !aside &&
          (await run(
            ["status", "--porcelain", "--untracked-files=all", ...skip],
            worktree,
          ));
        const hidden = snapshotFollows
          ? []
          : hiddenIndexPaths(
              await run(
                ["ls-files", "-v", "-z"],
                worktree,
                false,
                false,
                RELEASE_INDEX_OUTPUT_BYTES,
              ),
            );
        if (hidden.length)
          refuse(
            "INPUT_CONFLICT",
            `Clear assume-unchanged or skip-worktree flags before closing the lane: ${hidden.slice(0, 5).join(", ")}${hidden.length > 5 ? ` and ${hidden.length - 5} more` : ""}`,
          );
        const ignored =
          snapshotFollows &&
          baseline !== undefined &&
          !retained &&
          previousIgnored !== undefined
            ? previousIgnored
            : (
                await run(
                  [
                    "status",
                    "--porcelain",
                    "--ignored",
                    ...("setAside" in input && input.setAside
                      ? ["--no-renames"]
                      : []),
                    "--untracked-files=normal",
                    ...skip,
                    "-z",
                  ],
                  worktree,
                )
              )
                .split("\0")
                .filter((row) => row.startsWith("!! "))
                .map((row) => row.slice(3));
        if (!("worktree" in input) && (ignored.length || dirty || retained)) {
          forceSubmodule = await checkLaneModules(
            files,
            worktree,
            slash(checkout) + "/.worktrees",
            aside
              ? ""
              : await run(
                  ["ls-files", "--stage", "-z"],
                  worktree,
                  false,
                  false,
                  RELEASE_INDEX_OUTPUT_BYTES,
                ),
            retained,
            (args, cwd) =>
              run(args, cwd, false, false, RELEASE_INDEX_OUTPUT_BYTES, true),
            (message) => refuse("INPUT_CONFLICT", message),
          );
        } else forceSubmodule = false;
        if (dirty) refuse("INPUT_CONFLICT", "Lane checkout is not clean");
        const protectedPaths = ignored.filter(
          (path) =>
            !discardable.some((allowed) =>
              allowed.endsWith("/")
                ? path.startsWith(allowed)
                : path === allowed,
            ),
        );
        if (protectedPaths.length && !input.discardIgnored) {
          next = [
            ["git", "-C", worktree, "status", "--ignored"],
            [...resume, "--discard-ignored"],
          ];
          refuse(
            "INPUT_CONFLICT",
            "setAside" in input && input.setAside
              ? "Preserve ignored files or authorize --discard-ignored"
              : `Preserve ignored paths before discarding: ${protectedPaths.join(", ")}`,
          );
        }
        return ignored;
      }
      const initialWorktree = exists();
      if (initialWorktree) await clean();
      else if (!progress) refuse("INPUT_CONFLICT", "Lane checkout is missing");
      current = issueView(state, ids, id, input.id);
      const linked = deliveryLinks(state, id).some(
        (link) => link.url === pull.url,
      );
      const landingKey = `landing:${id}:${input.pr}`;
      const accepted = state.get(landingKey);
      const generation = state.lease(key(id))?.generation;
      const landingNote = () =>
        `PR #${input.pr} landed: ${pull.url}\nMerge commit: ${mergeCommit}\n${hosted ? "Hosted CI evidence" : "Receipt"}: ${receipt}`;
      const landingRecord = (note = landingNote()) => ({
        id,
        pr: input.pr,
        receipt,
        branch,
        worktree,
        generation,
        head,
        mergeCommit,
        note,
      });
      const matchesLanding = () =>
        canonical(accepted?.value) === canonical(landingRecord());
      if (hosted) {
        const saved = accepted?.value as { receipt?: string } | undefined;
        receipt = saved?.receipt ?? "";
        if (!receipt || !matchesLanding()) {
          const result = await hostedGate(
            {
              process: executor,
              root: checkout,
              environment: env,
              clock: { now: clock },
            },
            { pr: input.pr! },
            { timeoutMs: 20000 },
            { signal, deadline },
            head,
          );
          receipt = result.verdict === "PASS" ? (result.receipt ?? "") : "";
          if (!receipt) refuse("HOSTED_EVIDENCE_UNVERIFIED", "CI Gate failed");
        }
        if (progress && progress.receipt !== receipt)
          refuse("INPUT_CONFLICT", "Resume the pending close arguments");
      }
      if (
        (!dropped && keepOpen && current.status !== "open") ||
        (!keepOpen &&
          current.status === "closed" &&
          (!linked || current.receipt !== receipt))
      )
        refuse("INPUT_CONFLICT", "Issue was closed by another landing");
      // Recovery is authorized only by the exact fenced landing, never by a file journal.
      const resumingLanding =
        !dropped &&
        !keepOpen &&
        current.status === "closed" &&
        matchesLanding();
      if (!resumingLanding) assertHeld(state, id);
      const fastForwarding = !dropped && head !== pull.headRefOid;
      const prefetchedPull = dropped
        ? undefined
        : await proveMain(
            pull.baseRefName,
            mergeCommit,
            fastForwarding &&
              hasBranch &&
              initialWorktree &&
              input.pr !== undefined
              ? input.pr
              : undefined,
          );
      async function verifyFiles(merge: string, head: string) {
        return readMergeFiles(
          (args, stdin) =>
            execute(args, checkout, false, undefined, true, stdin),
          merge,
          head,
          refuse,
        );
      }
      async function proveMain(
        base: string | undefined,
        mergeCommit: string,
        pullNumber?: number,
      ) {
        if (git.kind !== "resolved") return refuse("UNAVAILABLE", git.reason);
        // A merge into another branch has not landed. Check before any write.
        const main = await laneMainBranch(config, () =>
          run(
            ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
            checkout,
            false,
            true,
          ),
        );
        if (base !== main)
          refuse("PR_NOT_MERGED", `PR must be merged into ${main}`);
        // Fetch main into a ref only this call uses: FETCH_HEAD is shared, and
        // any other fetch in the repository can overwrite it.
        const mainId =
          bound.crypto?.randomUUID() ??
          fail("UNAVAILABLE", "Lane close requires crypto");
        await sweepPrivateRefs(
          executor,
          git,
          checkout,
          env,
          clock(),
          files,
          mainId,
        );
        const mainLock = files.lock([privateRefLock(mainId)], {
            recoverDeadOwner: true,
          }),
          mainRef = privateRefName("lane-close", mainId, clock());
        let pullLock: ReturnType<FilesService["lock"]> | undefined;
        let pullRef: string | undefined;
        let handedOff = false;
        try {
          if (pullNumber !== undefined) {
            const pullId = bound.crypto?.randomUUID();
            if (pullId !== undefined) {
              pullLock = files.lock([privateRefLock(pullId)], {
                recoverDeadOwner: true,
              });
              pullRef = privateRefName("lane-close", pullId, clock());
            }
          }
          await run([
            "fetch",
            "origin",
            `+refs/heads/${main}:${mainRef}`,
            ...(pullNumber !== undefined && pullRef !== undefined
              ? [`+refs/pull/${pullNumber}/head:${pullRef}`]
              : []),
            ...PRIVATE_FETCH_FLAGS,
          ]);
          const common = await run(
            ["merge-base", mergeCommit, mainRef],
            checkout,
            false,
            true,
          );
          if (common.toLowerCase() !== mergeCommit.toLowerCase()) {
            // A shallow clone may simply lack the history that proves it.
            if (
              (await run(
                ["rev-parse", "--is-shallow-repository"],
                checkout,
                false,
                true,
              )) === "true"
            )
              refuse(
                "MERGE_UNVERIFIABLE",
                `This clone has shallow history, so the merge commit cannot be checked against ${main}. Run git fetch --unshallow origin and retry`,
              );
            refuse("PR_NOT_MERGED", `Merge commit is not on ${main}`);
          }
          if (pullRef !== undefined && pullLock !== undefined) {
            handedOff = true;
            return { mainRef, mainLock, pullRef, pullLock };
          }
          return undefined;
        } finally {
          if (!handedOff) {
            // Best effort: a leftover private ref is harmless and must not mask
            // the check result. The next lane command sweeps it.
            await dropPrivateRefs(
              executor,
              git,
              checkout,
              env,
              pullRef === undefined ? [mainRef] : [mainRef, pullRef],
              pullRef !== undefined,
            );
            if (pullLock !== undefined) releaseRefLock(pullLock);
            releaseRefLock(mainLock);
          }
        }
      }
      try {
        if (fastForwarding) {
          next = fastForward();
          if (!hasBranch || !exists())
            refuse("INPUT_CONFLICT", "Local head differs from PR head");
          if (prefetchedPull === undefined)
            await run(["fetch", "origin", `pull/${input.pr}/head`], worktree);
          if (
            (await run(
              ["rev-parse", prefetchedPull?.pullRef ?? "FETCH_HEAD"],
              worktree,
            )) !== pull.headRefOid
          )
            refuse("INPUT_CONFLICT", "Fetched PR head changed");
          await run(
            [
              "merge",
              "--ff-only",
              ...(input.setAside ? ["--no-overwrite-ignore"] : []),
              pull.headRefOid!,
            ],
            worktree,
          );
          if (input.setAside) {
            head = pull.headRefOid!;
            await clean();
          } else {
            head = await run(["rev-parse", "HEAD"], worktree);
            if (head !== pull.headRefOid)
              refuse("INPUT_CONFLICT", "Fast-forward missed the PR head");
          }
          next = [resume];
        }
      } finally {
        if (prefetchedPull !== undefined) {
          await dropPrivateRefs(
            executor,
            git,
            checkout,
            env,
            [prefetchedPull.mainRef, prefetchedPull.pullRef],
            true,
          );
          releaseRefLock(prefetchedPull.pullLock);
          releaseRefLock(prefetchedPull.mainLock);
        }
      }
      if (dropped && !noPr && head !== pull.headRefOid)
        await run(["fetch", "origin", `pull/${input.pr}/head`]);
      const ahead =
        dropped && head !== pull.headRefOid
          ? await run(["log", "--format=%H %s", `${pull.headRefOid}..${head}`])
          : "";
      if (noPr && head !== pull.headRefOid)
        await run(["merge-base", "--is-ancestor", pull.headRefOid!, head]);
      const archive =
        progress?.archive ??
        `close-${input.pr ?? `no-pr-${bound.crypto?.randomUUID() ?? fail("UNAVAILABLE", "No-PR close requires crypto")}`}.json`;
      if (
        typeof archive !== "string" ||
        !/^close-(?:[1-9]\d*|no-pr-[0-9a-f-]{36})\.json$/i.test(archive)
      )
        return refuse("INPUT_INVALID", "Invalid close archive name in journal");
      const note = state.formatComment(
        (dropped
          ? `${noPr ? `Lane dropped without a PR\nArchive: ${archive}` : `PR #${input.pr} dropped: ${pull.url}`}\nReason: ${dropped}`
          : landingNote()) +
          (ahead ? `\nBranch retained: ${branch}\nCommits preserved:\n` : ""),
        ahead ? ahead.split("\n") : [],
      );
      const matching = appended(state, `comment:${id}:`).find((record) => {
        const body = (record.value as { body?: string }).body;
        return (
          body === note || (!dropped && body?.startsWith(note + "\nChecks: "))
        );
      });
      const landing = landingRecord(note);
      const recovering =
        !dropped &&
        !keepOpen &&
        current.status === "closed" &&
        accepted !== undefined &&
        canonical(accepted.value) === canonical(landing);
      if (!recovering) assertHeld(state, id);
      const progressState: Record<string, unknown> = {
        ...progress,
        pr: input.pr,
        ...(noPr ? { noPr: true, base: pull.headRefOid } : {}),
        ...(hosted ? { hostedEvidence: true } : {}),
        receipt,
        keepOpen,
        ...(input.discardIgnored ? { discardIgnored: true } : {}),
        ...(input.setAside
          ? {
              setAside: asideRef,
              ignoredCount: progress?.ignoredCount ?? captured?.ignoredCount,
            }
          : {}),
        dropped,
        branch,
        worktree,
        head,
        mergeCommit,
        claimed: true,
        archive,
        ...(matching ? { commentId: matching.key } : {}),
      };
      const save = () =>
        files.write(journal.name, JSON.stringify(progressState), {
          area: "common",
        });
      const closing = {
        ...call,
        input: {
          id: current.id,
          receipt,
          reason: `PR #${input.pr} merged as ${mergeCommit.slice(0, 7)}`,
        },
      };
      const hostedProof = hosted ? receipt : undefined;
      const shouldClose = !keepOpen && current.status !== "closed";
      const learnedAt = mergeCommit.toLowerCase();
      let learning: Awaited<ReturnType<LearnFiles>>,
        learningRevision: number | undefined;
      const learnFiles: LearnFiles = async (record) => {
        if (learningRevision !== undefined) {
          if (learningRevision !== record.revision)
            refuse(
              "REVISION_CONFLICT",
              "Issue changed while learning delivered files; retry",
            );
          return learning;
        }
        const previous = stored(record);
        if (previous.status !== current.status)
          refuse("INPUT_CONFLICT", "Issue was closed by another landing");
        if (keepOpen && previous.filesAt === learnedAt) return undefined;
        learningRevision = record.revision;
        const paths = await verifyFiles(learnedAt, head.toLowerCase());
        learning = learnMergeFiles(
          previous,
          paths,
          learnedAt,
          keepOpen,
          refuse,
        );
        return learning;
      };
      if (input.setAside && !fastForwarding && exists()) await verifyAside();
      if (!dropped) {
        const checkedIssue = await (operations["issue.close"] as CloseIssue)(
          closing,
          shouldClose ? true : "receipt",
          pull.url,
          hostedProof,
          recovering ? undefined : learnFiles,
        );
        if (keepOpen) current = checkedIssue;
        if (!linked)
          await operations["issue.link"]({
            ...call,
            input: { id: current.id, relation: "delivers", url: pull.url! },
          });
        if (!keepOpen && !recovering)
          persist(state, landingKey, landing, accepted?.revision ?? 0, key(id));
      }
      save();
      if (shouldClose)
        current = await (operations["issue.close"] as CloseIssue)(
          closing,
          false,
          pull.url,
          hostedProof,
          learnFiles,
        );
      if (!matching) {
        const written = recovering
          ? state.appendLandingComment({
              id,
              pr: input.pr!,
              receipt,
              generation: generation!,
            })
          : appendNext(state, `comment:${id}:`, { id, body: note }, key(id));
        Object.assign(progressState, { commentId: written.key });
        save();
      }
      if (dropped || keepOpen) assertHeld(state, id);
      let reason = "The lane directory is no longer a git worktree";
      let found = place(),
        removed = false,
        discardLeftover: string | undefined;
      if (
        hasBranch &&
        found !== "worktree" &&
        (await run(["rev-parse", ref])) !== head
      )
        refuse("INPUT_CONFLICT", "Lane head changed during close");
      if (found === "worktree") {
        await clean();
        let removalPath = worktree;
        const lanes = slash(checkout) + "/.worktrees";
        if (input.setAside) {
          const name =
            ".closing-" +
            (bound.crypto?.randomUUID() ??
              fail("UNAVAILABLE", "Lane close requires crypto"));
          progressState.closing = name;
          save();
          removalPath = lanes + "/" + name;
          const moved = await execute(
            ["worktree", "move", worktree, removalPath],
            checkout,
            false,
            worktree,
          );
          if (moved.exitCode !== 0 || moved.timedOut) {
            if (!exists() || files.lane(removalPath, lanes) !== "missing")
              refuse(
                "INPUT_CONFLICT",
                "Inspect .worktrees/" +
                  name +
                  " and git worktree list before resuming the interrupted close.",
              );
            const registered = (
              await run(["worktree", "list", "--porcelain", "-z"], checkout)
            )
              .split("\0\0")
              .map((record) => record.split("\0"))
              .find(
                (fields) =>
                  pathKey(porcelain(fields, "worktree") ?? "") ===
                  pathKey(worktree),
              );
            if (
              !registered ||
              porcelain(registered, "branch") !== ref ||
              porcelain(registered, "HEAD") !== head ||
              registered.some((field) => /^prunable(?: |$)/.test(field))
            )
              refuse(
                "INPUT_CONFLICT",
                "Cannot verify the registered lane after git worktree move failed",
              );
            if (registered?.some((field) => /^locked(?: |$)/.test(field)))
              refuse(
                "INPUT_CONFLICT",
                "Git kept the locked worktree. Unlock the lane before retrying.",
              );
            removalPath = worktree;
          } else {
            next = [
              ["git", "worktree", "move", ".worktrees/" + name, lanePath],
              resume,
            ];
          }
          try {
            const currentIgnored = await checkClean(
              removalPath,
              branch,
              head,
              resume,
              true,
              ignored,
            );
            if (canonical(currentIgnored) !== canonical(ignored))
              refuse("INPUT_CONFLICT", "Ignored paths changed during close");
            await verifyAside(removalPath);
          } catch {
            refuse(
              "INPUT_CONFLICT",
              "The lane changed or could not be verified. Inspect " +
                laneWorktreePath(removalPath) +
                " and " +
                asideRef +
                " before retrying.",
            );
          }
        }
        let discardTrash: string | undefined;
        if (ignored.length)
          discardTrash = files.laneDiscard(
            removalPath,
            `${slash(checkout)}/.worktrees`,
            ignored,
          );
        const removal = await execute(
          [
            "worktree",
            "remove",
            ...(input.setAside || (ignored.length && forceSubmodule)
              ? ["--force"]
              : []),
            removalPath,
          ],
          checkout,
          false,
          removalPath,
        );
        removed = removal.exitCode === 0 && !removal.timedOut;
        if (
          removalPath !== worktree &&
          (!removed || files.lane(removalPath, lanes) !== "missing")
        )
          refuse(
            "INPUT_CONFLICT",
            "Git could not remove the isolated lane. Check git worktree list and " +
              laneWorktreePath(removalPath) +
              " before retrying. Saved work: " +
              asideRef,
          );
        Object.assign(progressState, {
          cleanup: removed ? "removed" : "remove-attempted",
        });
        save();
        found = place();
        if (!removed)
          reason = removal.timedOut
            ? "git worktree remove timed out"
            : (removal.stderr
                .split(/\r?\n/)
                .map((line) => line.trim())
                .find(Boolean) ??
              `git worktree remove exited ${removal.exitCode}`);
        else if (found !== "missing")
          reason =
            "git worktree remove reported success, but the lane directory remains";
        if (discardTrash !== undefined)
          discardLeftover = await files.laneSweep(
            discardTrash,
            `${slash(checkout)}/.worktrees`,
            Math.max(0, deadline - clock() - LANE_DISCARD_RESERVE_MS),
          );
      }
      if (found === "unknown")
        refuse(
          "INPUT_CONFLICT",
          `Issue ${current.id} is ${current.status}, but Forge cannot read the lane directory ${lanePath}: ${redactLanePathText(unreadable, worktree, checkout, windows)}`,
        );
      const trees = (await run(["worktree", "list", "--porcelain", "-z"]))
        .split("\0\0")
        .map((record) => record.split("\0"));
      if (
        found === "worktree" ||
        trees.some((fields) =>
          fields.some(
            (field) =>
              field.startsWith("worktree ") &&
              pathKey(field.slice(9)) === pathKey(worktree),
          ),
        )
      ) {
        next =
          found === "worktree"
            ? [resume]
            : found === "missing"
              ? [["git", "worktree", "remove", worktree], resume]
              : [["git", "worktree", "prune"], resume];
        const cleanupReason =
          found === "leftover" && !empty
            ? `${reason}; the directory is not proven empty`
            : reason;
        const keptPath = lanePath,
          cleanupDetail = redactLanePathText(
            cleanupReason,
            worktree,
            checkout,
            windows,
          );
        refuse(
          "INPUT_CONFLICT",
          `Issue ${current.id} is ${current.status}, but git kept the worktree ${keptPath}: ${cleanupDetail}${found === "leftover" ? "; git worktree prune acts on the whole repository" : ""}`,
        );
      }
      if (found === "leftover" && !empty) {
        next = [resume];
        refuse(
          "INPUT_CONFLICT",
          `Issue ${current.id} is ${current.status}, but the lane directory ${lanePath} is not proven empty; remove its contents yourself, then resume`,
        );
      }
      const deleting =
        !input.setAside &&
        input.attempt === undefined &&
        hasBranch &&
        (!dropped || (noPr && head === pull.headRefOid));
      const holder = trees
        .find((fields) => fields.includes(`branch ${ref}`))?.[0]
        ?.slice(9);
      if ((deleting || input.setAside) && holder !== undefined) {
        const holderPath =
          pathKey(holder) === pathKey(checkout)
            ? "[checkout path]"
            : laneWorktreePath(holder, "[worktree path]");
        refuse(
          "INPUT_CONFLICT",
          `Lane close stopped: the worktree ${holderPath} has ${branch} checked out. Issue ${current.id} is ${current.status}; the branch, registry row and journal were kept. Free the branch in that worktree, then resume`,
        );
      }
      if (deleting) await run(["update-ref", "-d", ref, head]);
      if (dropped)
        files.write(
          `forge-lane-runs/${lane?.issue ?? current.id}/${archive}`,
          JSON.stringify(progressState),
          { area: "common" },
        );
      dropLane(files, saved, laneId);
      files.remove(journal.name, { area: "common" });
      const discardPath =
        discardLeftover === undefined
          ? undefined
          : discardLeftover.slice(slash(checkout).length + 1);
      return {
        issue: current.id,
        status: current.status,
        removed: true,
        discarded: input.setAside ? [] : ignored,
        ...(input.setAside
          ? {
              setAside: asideRef,
              ignoredCount: progressState.ignoredCount,
              restore: [
                "git",
                "-c",
                "core.autocrlf=false",
                attributes,
                "worktree",
                "add",
                "--detach",
                lanePath,
                asideRef,
              ],
            }
          : {}),
        ...(found === "leftover" || discardPath !== undefined
          ? {
              leftover: {
                path: found === "leftover" ? lanePath : (discardPath as string),
                reason: redactLanePathText(
                  found === "leftover"
                    ? empty
                      ? reason
                      : `${reason}; the directory is not proven empty`
                    : "the ignored tree moved aside is still being deleted",
                  worktree,
                  checkout,
                  windows,
                ),
                empty: found === "leftover" && empty,
                next: [
                  ...(found === "leftover" && empty
                    ? [["rmdir", lanePath]]
                    : []),
                  ...(discardPath === undefined
                    ? []
                    : [["rmdir", discardPath]]),
                ],
              },
            }
          : {}),
      };
    } finally {
      try {
        if (removalStopped) releaseReservation?.();
      } finally {
        releaseLocks(runLock, lock);
      }
    }
  },
};
const operations: Operations<WorkOperations> = {
  ...laneOperations,
  "lane.close": async (call) => {
    const { receipt, pr } = call.input;
    if (receipt?.startsWith("github-actions:"))
      fail(
        "RECEIPT_INVALID",
        `GitHub evidence requires forge lane close <id> --pr ${pr} --hosted-evidence in harshanandak/forge. Elsewhere supply a local PASS receipt.`,
      );
    const result = await cleanup.run(call);
    if (!("status" in result))
      fail("INPUT_CONFLICT", "Unexpected worktree release");
    return result;
  },
  "issue.create": ({ input, services, config }) => {
    const { state, ids } = bind(services, config);
    const declarations = normalizeFileDeclarations(input, ["expectedFiles"]);
    if (!declarations.ok) fail("INPUT_INVALID", declarations.message);
    checkKind(input.kind);
    const dependsOn = [...new Set((input.dependsOn ?? []).map(ids.stored))];
    const parent =
      input.parent === undefined ? undefined : ids.stored(input.parent);
    // The owner picks the number and advances its floor in the write's own transaction.
    const written = state.putNext(`issue:${STORED}`, (_key, sequence) => {
      const id = `${STORED}${sequence}`;
      const readSet = validateDependencies(state, id, dependsOn, ids);
      if (parent !== undefined) get(state, parent, input.parent);
      const value: Stored = {
        id,
        prefix: ids.prefix,
        title: input.title,
        status: "open",
        labels: input.labels ?? [],
        dependsOn,
        createdAt: stamp(state),
        ...(input.kind ? { kind: input.kind } : {}),
        ...(input.body === undefined ? {} : { body: input.body }),
        ...(parent === undefined ? {} : { parent }),
        ...declarations.patch,
      };
      boundedItem(state, value, 1, ids);
      return { value, readSet };
    });
    return item(state, checkedNext(state, written), ids);
  },
  "issue.show": ({ input, services, config }) => {
    const { state, ids, id } = issueTarget(services, config, input.id),
      invited = invitations(state, id);
    const slots = state.get(`slots:${id}`)?.value as
      { count: number } | undefined;
    if (slots)
      return {
        ...issueView(state, ids, id, input.id),
        mode: "competing",
        slots: slots.count,
        attempts: attempts(state, id).map((row) => attemptView(state, row)),
        ...(state.get(`selection:${id}`)
          ? {
              selection: state.get(`selection:${id}`)!.value as NonNullable<
                TrackerItem["selection"]
              >,
            }
          : {}),
      };
    if (invited.length)
      return {
        ...issueView(state, ids, id, input.id),
        mode: "collaborative",
        participants: invited.flatMap(
          (record) => live(state, record.key) ?? [],
        ),
      };
    return issueView(state, ids, id, input.id);
  },
  "issue.orient": () =>
    fail(
      "UNAVAILABLE",
      "issue.orient is served by the assembled Forge host, which pairs the issue with local Context Docs",
      { repair: "Run forge issue orient through the forge CLI or MCP." },
    ),
  "issue.why": () =>
    fail(
      "UNAVAILABLE",
      "issue.why is served by the assembled Forge host, which pairs local git history with issue and decision state",
      { repair: "Run forge why through the forge CLI or MCP." },
    ),
  "issue.preflight": () =>
    fail(
      "UNAVAILABLE",
      "issue.preflight is served by the assembled Forge host, which packs local project state into a preflight packet",
      { repair: "Run forge preflight through the forge CLI or MCP." },
    ),
  "issue.list": listOperation(),
  "issue.tree": ({ input, services, config }) => {
    const { state, ids } = bind(services, config);
    const records = state.list("issue:");
    const byId = new Map(records.map((record) => [stored(record).id, record]));
    const children = new Map<string, StateRecord[]>();
    for (const record of records) {
      const parent = stored(record).parent;
      if (parent !== undefined) {
        const rows = children.get(parent) ?? [];
        rows.push(record);
        children.set(parent, rows);
      }
    }
    let left = input.limit ?? 1000;
    let truncated = false;
    const take = () => {
      if (left > 0) {
        left--;
        return true;
      }
      truncated = true;
      return false;
    };
    const emitted = new Set<string>();
    const nodes = (rows: readonly StateRecord[], depth: number): TreeNode[] => {
      const result: TreeNode[] = [];
      for (const record of rows) {
        const id = stored(record).id;
        if (emitted.has(id)) continue;
        if (!take()) break;
        emitted.add(id);
        const all = children.get(id) ?? [];
        const open = all.filter((row) => stored(row).status === "open");
        if (depth === 3 && open.length) truncated = true;
        result.push({
          item: item(state, record, ids),
          openChildren: open.length,
          closedChildren: all.length - open.length,
          children: depth === 3 ? [] : nodes(open, depth + 1),
        });
      }
      return result;
    };
    const epics = records.filter(
      (record) =>
        stored(record).kind === "epic" && stored(record).status === "open",
    );
    const roots = epics.filter((record) => {
      const parent = byId.get(stored(record).parent ?? "");
      return parent === undefined || stored(parent).status !== "open";
    });
    const items =
      input.id === undefined
        ? [...nodes(roots, 0), ...nodes(epics, 0)]
        : nodes([get(state, ids.stored(input.id), input.id)], 0);
    const summary = (rows: readonly StateRecord[]) => ({
      count: rows.length,
      ids: rows
        .filter(() => take())
        .map((record) => ids.shown(stored(record).id)),
    });
    const open = records.filter((record) => stored(record).status === "open");
    return {
      items,
      parentless: summary(
        open.filter((record) => stored(record).parent === undefined),
      ),
      closedParents: summary(
        open.filter((record) => {
          const parent = byId.get(stored(record).parent ?? "");
          return parent !== undefined && stored(parent).status === "closed";
        }),
      ),
      truncated,
    };
  },
  "issue.board": ({ input, services, config }) =>
    board(services, input, config),
  "issue.ready": listOperation("ready"),
  "issue.blocked": listOperation("blocked"),
  "issue.stale": listOperation("stale"),
  "issue.update": ({ input, services, config }) => {
    const { state, ids } = bind(services, config);
    return update(
      state,
      {
        ...input,
        id: ids.stored(input.id),
        ...(input.dependsOn === undefined
          ? {}
          : { dependsOn: [...new Set(input.dependsOn.map(ids.stored))] }),
      },
      ids,
      input.id,
    );
  },
  "attempt.slots": ({ input, services, config }) => {
    const found = existingIssue(services, config, input.id),
      { ids, id } = found;
    const state = found.state.withOwnLease(key(id));
    assertHeld(state, id);
    if (!Number.isInteger(input.count) || input.count < 1 || input.count > 16)
      fail("INPUT_INVALID", "Slot count must be an integer from 1 to 16");
    const slot = state.get(`slots:${id}`),
      value = slot?.value as { count: number; next: number } | undefined;
    if (
      input.count <
      attempts(state, id).filter((row) => live(state, row.key)).length
    )
      fail("INPUT_CONFLICT", "Slot count cannot evict live attempts");
    if (value?.count !== input.count)
      persist(
        state,
        `slots:${id}`,
        { count: input.count, next: value?.next ?? 0 },
        slot?.revision ?? 0,
        key(id),
      );
    return { id: ids.shown(id) };
  },
  "attempt.reserve": ({ input, services, config }) => {
    services = withReadFence(services, input.id, config, ["selection"]);
    const { state, id } = issueTarget(services, config, input.id);
    const issue = get(state, id, input.id),
      slot = state.get(`slots:${id}`);
    if (state.get(`selection:${id}`))
      fail("INPUT_CONFLICT", "Already selected");
    if (stored(issue).status !== "open")
      fail("INPUT_CONFLICT", "Closed issues cannot be attempted");
    if (!slot)
      fail("ISSUE_NOT_COMPETING", "Coordinator must set attempt slots");
    const value = slot.value as { count: number; next: number },
      caller = state.holder();
    const active = attempts(state, id).filter((row) => live(state, row.key));
    const own = active.find((row) =>
      matches((row.value as Attempt).holder, caller),
    );
    if (own) return attemptView(state, own);
    if (attempts(state, id).length >= 16)
      fail("INPUT_CONFLICT", "An issue holds at most 16 attempts");
    if (active.length >= value.count)
      fail(
        "ATTEMPT_SLOTS_FULL",
        `${value.count} slots full: ${active.map((row) => (row.value as Attempt).id).join(", ")}`,
      );
    const attempt = `attempt-${value.next + 1}`,
      recordKey = `attempt:${id}:${attempt}`;
    const record: Attempt = {
      id: attempt,
      holder: caller,
      baseRevision: issue.revision,
      createdAt: stamp(state),
      ...(input.label === undefined ? {} : { label: input.label }),
    };
    state.acquire(key(recordKey), claimTtlMs(input.ttlSeconds, config), {
      readSet: revisionReads([issue, slot]),
      entries: [
        {
          key: slot.key,
          value: { ...value, next: value.next + 1 },
          expectRevision: slot.revision,
        },
        { key: recordKey, value: record, expectRevision: 0 },
      ],
    });
    return attemptView(state, state.get(recordKey)!);
  },
  "attempt.release": ({ input, services, config }) => {
    const { state, ids, id } = existingIssue(services, config, input.id);
    const record = attemptRecord(state, id, input.attempt);
    const released = state.releaseOwn(key(record.key));
    assertReleased(
      state,
      record.key,
      released,
      "Attempt release readback mismatch",
    );
    return { id: ids.shown(id) };
  },
  "attempt.evidence": ({ input, services, config }) => {
    const found = existingIssue(services, config, input.id),
      { ids, id } = found;
    const record = attemptRecord(found.state, id, input.attempt);
    const state = found.state.withOwnLease(key(record.key));
    assertHeld(state, record.key);
    const problem = evidenceProblem(input);
    if (problem === "sha")
      fail("INPUT_INVALID", "sha must be a full 40-hex commit id");
    if (problem === "metrics")
      fail(
        "INPUT_INVALID",
        "metrics must be a flat object of at most 32 numbers or strings",
      );
    if (input.receipt !== undefined) {
      const receipt = passReceipt(
        services,
        input.receipt,
        "Cannot verify receipt: the receipts slot is unbound",
        "Evidence requires an existing verified PASS receipt",
      );
      if (receipt.subject?.toLowerCase() !== input.sha.toLowerCase())
        fail("RECEIPT_HEAD_MISMATCH", "Receipt must cover the evidence sha");
    }
    const prefix = `evidence:${record.key}:`,
      { id: _id, ...proof } = input;
    persist(
      state,
      prefix + (state.count(prefix) + 1),
      {
        ...proof,
        sha: input.sha.toLowerCase(),
        holder: state.holder(),
        recordedAt: stamp(state),
      },
      0,
      key(record.key),
    );
    return { id: ids.shown(id) };
  },
  "attempt.select": ({ input, services, config }) => {
    const bound = issueTarget(services, config, input.id),
      { ids, id } = bound;
    const issue = get(bound.state, id, input.id),
      slots = bound.state.get(`slots:${id}`),
      rows = attempts(bound.state, id);
    const state = bound.state.withOwnLease(key(id));
    assertHeld(state, id);
    if (state.get(`selection:${id}`))
      fail("INPUT_CONFLICT", "Already selected");
    if (stored(issue).status !== "open")
      fail("INPUT_CONFLICT", "Closed issues cannot be selected");
    if (!slots)
      fail("ISSUE_NOT_COMPETING", "Coordinator must set attempt slots");
    const reason = input.reason.trim();
    if (!validReason(reason)) fail("INPUT_INVALID", REASON_REFUSAL);
    if (
      [input.attempt, input.combine, input.none].filter((v) => v !== undefined)
        .length !== 1 ||
      (input.none !== undefined && input.none !== true)
    )
      fail("INPUT_INVALID", "Choose attempt, combine or none");
    const evidenceFence: { key: string; expectRevision: number }[] = [];
    const requested = input.none
      ? []
      : (input.combine?.split(",").map((part) => {
          const pair = /^([^:]+):([a-f0-9]{40})$/i.exec(part);
          if (!pair)
            fail("INPUT_INVALID", "combine entries must be attempt-id:sha");
          return [pair[1]!, pair[2]!.toLowerCase()];
        }) ?? [[input.attempt!, undefined]]);
    const chosen = requested.map(([attempt, sha]) => {
      const row = rows.find((row) => (row.value as Attempt).id === attempt);
      const evidence = row
        ? appended(state, `evidence:${row.key}:`).map((r) => ({
            sha: (r.value as { sha: string }).sha.toLowerCase(),
          }))
        : [];
      const commit = sha ?? evidence.at(-1)?.sha;
      if (!row || !commit || !evidence.some((proof) => proof.sha === commit))
        fail("INPUT_CONFLICT", `Attempt ${attempt} has no matching evidence`);
      if (input.combine === undefined)
        evidenceFence.push({
          key: `evidence:${row.key}:${evidence.length + 1}`,
          expectRevision: 0,
        });
      return { attempt, sha: commit };
    });
    if (new Set(chosen.map((c) => c.attempt)).size !== chosen.length)
      fail("INPUT_INVALID", "An attempt may be chosen only once");
    state.putMany(
      [
        {
          key: `selection:${id}`,
          value: {
            mode: input.none ? "none" : input.combine ? "combine" : "single",
            chosen,
            reason,
            holder: state.holder(),
            selectedAt: stamp(state),
          },
          expectRevision: 0,
        },
        ...rows
          .filter(
            (row) =>
              !chosen.some((c) => c.attempt === (row.value as Attempt).id),
          )
          .map((row) => ({
            key: row.key,
            value: {
              ...(row.value as Attempt),
              superseded: { supersededBy: "selection", reason },
            },
            expectRevision: row.revision,
          })),
      ],
      {
        subject: key(id),
        readSet: revisionReads([issue, slots, ...rows]).concat(evidenceFence),
      },
    );
    return { id: ids.shown(id) };
  },
  "attempt.note": ({ input, services, config }) => {
    const found = existingIssue(services, config, input.id),
      { ids, id } = found;
    const record = attemptRecord(found.state, id, input.attempt);
    const state = found.state.withOwnLease(key(record.key));
    const prefix = `note:${record.key}:`;
    persist(
      state,
      `${prefix}${state.count(prefix) + 1}`,
      { attempt: input.attempt, body: input.body },
      0,
      key(record.key),
    );
    return { id: ids.shown(id) };
  },
  "issue.invite": ({ input, services, config }) => {
    const { state, ids, id } = existingIssue(services, config, input.id);
    assertHeld(state, id);
    const holder: LeaseHolder = {
      actor: state.holder().actor,
      session: {
        id: input.session,
        ...(input.device === undefined ? {} : { device: input.device }),
      },
    };
    const invited = invitations(state, id);
    if (
      !invited.some((record) =>
        matches((record.value as { holder: LeaseHolder }).holder, holder),
      )
    ) {
      if (invited.length >= 8)
        fail("INPUT_CONFLICT", "An issue holds at most 8 participants");
      persist(
        state,
        `participant:${id}:${invited.length + 1}`,
        { holder },
        0,
        key(id),
      );
    }
    return { id: ids.shown(id) };
  },
  "issue.join": ({ input, services, config }) => {
    const { state, ids, id } = issueTarget(services, config, input.id);
    const record = get(state, id, input.id),
      invited = invitations(state, id),
      caller = state.holder();
    if (stored(record).status !== "open")
      fail("INPUT_CONFLICT", "Closed issues cannot be joined");
    if (!invited.length)
      fail("ISSUE_NOT_COLLABORATIVE", "Coordinator invite required");
    const coordinator = live(state, id);
    if (coordinator && matches(coordinator.holder, caller))
      fail("INPUT_CONFLICT", "The coordinator cannot join its own issue");
    const invitation = invited.find((row) =>
      matches((row.value as { holder: LeaseHolder }).holder, caller),
    );
    if (!invitation) fail("PARTICIPANT_NOT_INVITED", "Holder needs an invite");
    const subject = key(invitation.key);
    const current = live(state, invitation.key);
    const lease =
      (current && matches(current.holder, caller) ? current : undefined) ??
      state.acquire(subject, claimTtlMs(input.ttlSeconds, config), {
        readSet: revisionReads([record, invitation]),
      });
    return { ...grant(state, invitation.key, lease, ids), id: ids.shown(id) };
  },
  "issue.leave": ({ input, services, config }) => {
    const { state, ids, id } = existingIssue(services, config, input.id);
    const caller = state.holder();
    const invitation = invitations(state, id).find((row) =>
      matches((row.value as { holder: LeaseHolder }).holder, caller),
    );
    if (!invitation)
      fail("LEASE_NOT_HELD", "This caller has no participant membership");
    const released = state.releaseOwn(key(invitation.key));
    assertReleased(
      state,
      invitation.key,
      released,
      "Released membership did not match its readback",
    );
    return { id: ids.shown(id) };
  },
  "issue.claim": ({ input, services, config }) => {
    const { state, ids, id } = issueTarget(services, config, input.id);
    const held = cleanupHeld(state, id);
    if (held) cleanupConflict(held);
    if (input.reopen !== undefined) {
      const record = get(state, id, input.id);
      const reopen = input.reopen.trim(),
        reason = input.reason?.trim();
      if (
        !validReason(reopen) ||
        (reason !== undefined && !validReason(reason))
      )
        fail("INPUT_INVALID", REASON_REFUSAL);
      if (stored(record).status !== "closed")
        fail("INPUT_CONFLICT", "Only closed issues can be reopened");
      const { receipt, withoutReceipt, closeReason, ...value } = stored(
        record,
      ) as Stored & { closeReason?: string };
      const graph = dependencyGraph(state);
      const blockers = claimBlockers(state, graph, value, ids);
      const current = live(state, id);
      if (
        blockers.length &&
        reason === undefined &&
        (!current || matches(current.holder, state.holder()))
      )
        refuseClaimBlocked(graph, ids, blockers);
      const reservation = state.get(cleanupKey(id));
      const reserved = cleanupHeld(state, id);
      if (reserved) cleanupConflict(reserved);
      const readSet = [
        { key: record.key, expectRevision: record.revision },
        { key: cleanupKey(id), expectRevision: reservation?.revision ?? 0 },
        ...dependencyReads(graph, value.dependsOn),
      ];
      const prefix = `reopen:${id}:`;
      const entries = [
        {
          key: record.key,
          value: { ...value, status: "open" },
          expectRevision: record.revision,
        },
        {
          key: `${prefix}${state.count(prefix) + 1}`,
          value: {
            ...(receipt === undefined ? {} : { receipt }),
            ...(withoutReceipt === undefined ? {} : { withoutReceipt }),
            ...(closeReason === undefined ? {} : { closeReason }),
            reason: reopen,
            ...(reason === undefined ? {} : { claimReason: reason }),
            holder: state.holder(),
          },
          expectRevision: 0,
        },
      ];
      const own =
        current && matches(current.holder, state.holder())
          ? current
          : undefined;
      if (own) {
        state
          .withOwnLease(key(id))
          .putMany(entries, { subject: key(id), readSet });
      }
      const acquired =
        own ??
        state.acquire(key(id), claimTtlMs(input.ttlSeconds, config), {
          readSet,
          entries,
          ...(reason === undefined ? {} : { metadata: { reason } }),
        });
      return {
        ...grant(state, id, acquired, ids),
        ...claimWarnings(blockers),
      };
    }
    if (stored(get(state, id, input.id)).status === "closed")
      fail("INPUT_CONFLICT", "Closed issues cannot be claimed", {
        repair: `forge issue claim ${input.id} --reopen "<why>"`,
      });
    if (stored(get(state, id, input.id)).status !== "open")
      fail("INPUT_CONFLICT", "Closed issues cannot be claimed");
    const record = get(state, id, input.id);
    const value = {
      ...stored(record),
      dependsOn: stored(record).dependsOn ?? [],
    };
    const graph = dependencyGraph(state);
    const blockers = claimBlockers(state, graph, value, ids);
    const reason = input.reason?.trim();
    if (input.reason !== undefined && !validReason(reason))
      fail("INPUT_INVALID", REASON_REFUSAL);
    const readSet = [
      { key: record.key, expectRevision: record.revision },
      ...dependencyReads(graph, value.dependsOn),
    ];
    const acquire = () =>
      state.acquire(key(id), claimTtlMs(input.ttlSeconds, config), {
        readSet,
        ...(reason === undefined ? {} : { metadata: { reason } }),
      });
    const replayed = live(state, id) ? acquire() : undefined;
    if (!replayed && blockers.length && reason === undefined)
      refuseClaimBlocked(graph, ids, blockers);
    const acquired = replayed ?? acquire();
    // Cleanup may reserve between the first check and acquiring the issue lease.
    const reserved = cleanupHeld(state, id);
    if (reserved) {
      state.release(key(id));
      cleanupConflict(reserved);
    }
    // Another holder may close between the initial read and acquisition.
    if (stored(get(state, id, input.id)).status !== "open") {
      state.release(key(id));
      fail(
        "INPUT_CONFLICT",
        "The issue closed during acquisition; the grant was revoked",
      );
    }
    return { ...grant(state, id, acquired, ids), ...claimWarnings(blockers) };
  },
  "issue.renew": ({ input, services, config }) => {
    const { state, ids, id } = existingIssue(services, config, input.id);
    return grant(
      state,
      id,
      state.renew(key(id), claimTtlMs(input.ttlSeconds, config)),
      ids,
    );
  },
  "issue.release": ({ input, services, config }) => {
    const { state, ids, id } = existingIssue(services, config, input.id);
    const released = state.release(key(id));
    assertReleased(
      state,
      id,
      released,
      "Released lease did not match its readback",
    );
    return { id: ids.shown(id) };
  },
  "issue.close": async (
    { input, services, config, signal },
    validateOnly: boolean | "receipt" = false,
    deliveredUrl?: string,
    hostedProof?: string,
    learnFiles?: LearnFiles,
  ) => {
    services = withReadFence(services, input.id, config, [
      "slots",
      "selection",
    ]);
    const { state, ids, id } = issueTarget(services, config, input.id);
    const record = get(state, id, input.id);
    const competition = prefixReads(state, id, ["slots", "selection"]);
    if (
      !validateOnly &&
      competition[0]!.expectRevision > 0 &&
      competition[1]!.expectRevision === 0
    ) {
      assertHeld(state, id);
      fail(
        "INPUT_CONFLICT",
        "Select an attempt before closing a competing issue",
        {
          repair: `forge attempt select ${ids.shown(id)} --attempt <attempt-id> --reason "<why>"; or forge attempt select ${ids.shown(id)} --none --reason "<why>"`,
        },
      );
    }
    const receiptId = input.receipt;
    const verifiedHosted = Boolean(deliveredUrl) && receiptId === hostedProof;
    if (receiptId !== undefined && !verifiedHosted) {
      if (receiptId.startsWith("github-actions:"))
        fail(
          "RECEIPT_INVALID",
          `Run forge issue close ${ids.shown(id)} --receipt <local-pass-id> locally or forge issue close ${ids.shown(id)} --pr <n> with a cloud GitHub verifier. For an explicit exemption use --without-receipt "<reason>".`,
        );
      const receipt = passReceipt(
        services,
        receiptId,
        "Cannot verify receipt: the receipts slot is unbound; bind forge.receipts@1 or omit receipt and supply withoutReceipt",
        "Closing requires an existing verified PASS receipt",
        closeReceiptNeedsNewest(receiptId, verifiedHosted, record),
      );
      let link = deliveryLinks(state, id).findLast(
        (link) => deliveredUrl === undefined || link.url === deliveredUrl,
      );
      if (!link && validateOnly && deliveredUrl)
        link = { id, relation: "delivers", url: deliveredUrl };
      const closeRepair =
        `Link a merged PR with forge issue link ${ids.shown(id)} --relation delivers --url <pr-url>, then close with --receipt <receipt-id>; ` +
        `or omit --receipt and run forge issue close ${ids.shown(id)} --without-receipt "<reason>".`;
      if (
        !link ||
        !/^https:\/\/[^\s/]+\/[^\s/]+\/[^\s/]+\/pull\/[1-9]\d*\/?$/.test(
          link.url,
        )
      )
        fail("PR_UNLINKED", "Link the delivered pull request before closing", {
          repair: closeRepair,
        });
      const bound = services as {
        process?: ProcessService;
        environment?: EnvironmentService;
      };
      if (!bound.process || !bound.environment)
        fail(
          "UNAVAILABLE",
          "Verifying the delivered PR requires process and environment services",
        );
      let output: string;
      let prNotFound = false;
      try {
        const env = bound.environment.select(GITHUB_ENV);
        const gh = bound.process.resolve("gh", env);
        if (gh.kind !== "resolved")
          fail("UNAVAILABLE", "Install gh to verify the delivered PR");
        const result = await bound.process.run(
          gh,
          ["pr", "view", link.url, "--json", "state,headRefOid,mergeCommit"],
          {
            cwd: bound.process.cwd,
            env,
            timeoutMs: 20000,
            maxOutputBytes: 16384,
            signal,
          },
        );
        prNotFound =
          result.exitCode !== null &&
          result.exitCode !== 0 &&
          !result.timedOut &&
          !result.truncated &&
          /^GraphQL: Could not resolve to a PullRequest with the number of [1-9]\d*\.(?: \(repository\.pullRequest\))?\s*$/.test(
            result.stderr,
          );
        if (result.exitCode !== 0 || result.timedOut || result.truncated)
          fail("UNAVAILABLE", "Could not read the delivered PR; retry");
        output = result.stdout;
      } catch {
        if (prNotFound)
          fail("PR_NOT_FOUND", `Could not find delivered PR ${link.url}`, {
            repair: closeRepair,
          });
        fail("UNAVAILABLE", "Could not read the delivered PR; retry");
      }
      let pr: unknown;
      try {
        pr = JSON.parse(output);
      } catch {
        fail("UNAVAILABLE", "gh returned invalid PR data");
      }
      const commit = (value: unknown): value is string =>
        typeof value === "string" &&
        /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
      if (
        typeof pr !== "object" ||
        pr === null ||
        !("state" in pr) ||
        typeof pr.state !== "string" ||
        !["OPEN", "CLOSED", "MERGED"].includes(pr.state) ||
        !("headRefOid" in pr) ||
        !commit(pr.headRefOid) ||
        !("mergeCommit" in pr) ||
        !(
          pr.mergeCommit === null ||
          (typeof pr.mergeCommit === "object" &&
            "oid" in pr.mergeCommit &&
            commit(pr.mergeCommit.oid))
        ) ||
        (pr.state === "MERGED" && pr.mergeCommit === null)
      )
        fail("UNAVAILABLE", "gh returned invalid PR data");
      if (pr.state !== "MERGED")
        fail(
          "PR_NOT_MERGED",
          "The newest delivered PR must be merged before closing",
        );
      if (
        receipt.subject !== pr.headRefOid &&
        receipt.subject !== (pr.mergeCommit as { oid: string }).oid
      )
        fail(
          "RECEIPT_HEAD_MISMATCH",
          "Receipt must cover the delivered PR's final head or merge commit",
        );
    } else if (input.receipt === undefined && !input.withoutReceipt?.trim()) {
      fail(
        "RECEIPT_REQUIRED",
        "Supply a PASS receipt or an explicit withoutReceipt reason",
      );
    }
    if (validateOnly === "receipt") {
      const learned = learnFiles ? await learnFiles(record) : undefined;
      if (!learned) return item(state, record, ids);
      const value = { ...stored(record), ...learned };
      boundedItem(state, value, record.revision + 1, ids);
      return item(
        state,
        persist(state, key(id), value, record.revision, key(id)),
        ids,
      );
    }
    const {
      receipt: _previousReceipt,
      withoutReceipt: _previousExemption,
      ...previous
    } = stored(record);
    // The reason and status share one accepted record; there is no second close write.
    const value = {
      ...previous,
      status: "closed",
      ...(input.receipt === undefined
        ? { withoutReceipt: input.withoutReceipt! }
        : { receipt: input.receipt }),
      ...(input.reason === undefined ? {} : { closeReason: input.reason }),
    };
    const revision = record.revision + 1;
    const candidate = boundedItem(state, value, revision, ids, false);
    const learned = learnFiles ? await learnFiles(record) : undefined;
    const delivered = learned ? { ...value, ...learned } : value;
    const projection = learned
      ? boundedItem(state, delivered, revision, ids)
      : candidate;
    if (validateOnly) return projection;
    if (closeReceiptNeedsNewest(receiptId, verifiedHosted, record))
      refuseSupersededReceipt(services, receiptId);
    return item(
      state,
      persist(state, key(id), delivered, record.revision),
      ids,
    );
  },
  "issue.comment": ({ input, services, config }) => {
    const { state, ids, id } = existingIssue(services, config, input.id);
    const generation = live(state, id)?.generation;
    const comment = { id, body: input.body };
    const written = appendNext(state, `comment:${id}:`, comment);
    return {
      id: ids.shown(id),
      commentId: written.key,
      ...(generation ? { generation } : {}),
    };
  },
  "issue.call": ({ input, services, config }) => {
    const { state, ids } = bind(services, config);
    const { id, comments, used, stop, minutes } = callBudget(
      state,
      ids,
      input.id,
    );
    const prefix = `comment:${id}:`;
    if (used >= 60 || minutes < 1)
      fail(
        "LIMIT_REACHED",
        `Intent ${ids.shown(id)} is limited to 60 calls and 30 hours`,
      );
    const call = used + 1;
    const written = checked(
      state,
      state.putNext(prefix, () => {
        // The budget was read before the lock: the comments it came from must still be the whole sequence.
        // The same number maxNumber sees: the trailing digits of each key, so a key with none (an imported
        // comment:<id>:draft) counts for 0 and cannot read as NaN against it.
        const highest = comments.reduce(
          (max, record) =>
            Math.max(max, Number(/\d+$/.exec(record.key)?.[0] ?? 0)),
          0,
        );
        if (
          state.count(prefix) !== comments.length ||
          state.maxNumber(prefix) !== highest
        )
          fail(
            "REVISION_CONFLICT",
            "Calls changed while this call was read; retry",
          );
        return {
          value: {
            id,
            body: `call ${call} ${input.role}${input.route === undefined ? "" : ` ${input.route}`}`,
            call,
          },
        };
      }),
    );
    return {
      id: ids.shown(id),
      commentId: written.key,
      call,
      left: 60 - call,
      timeboxMinutes: Math.min(45, minutes),
      stopBy: new Date(
        used ? stop : Date.parse(written.updatedAt) + CALL_WINDOW,
      ).toISOString(),
    };
  },
  "issue.checkpoint": ({ input, services, config }) => {
    const { state, ids, id } = existingIssue(services, config, input.id);
    const length = [...input.next].length;
    if (!length || length > 300)
      fail("INPUT_INVALID", "Checkpoint next must contain 1-300 characters");
    const { id: _given, ...checkpoint } = input;
    const written = appendNext(state, `comment:${id}:`, {
      id,
      body: `checkpoint ${input.step}${input.head ? ` ${input.head}` : ""} next: ${input.next}`,
      checkpoint,
    });
    return { id: ids.shown(id), commentId: written.key };
  },
  "issue.resume": ({ input, services, config }) => {
    const { state, ids } = bind(services, config);
    if (input.id === undefined) {
      const items: ResumeRow[] = [];
      for (const record of state.list("issue:")) {
        const value = stored(record);
        if (value.status !== "open") continue;
        const checkpoint = recovery(appended(state, `comment:${value.id}:`));
        if (!checkpoint || checkpoint.step === "merged") continue;
        const lease = unreleased(state, value.id);
        items.push({
          id: ids.shown(value.id),
          title: value.title,
          step: checkpoint.step,
          time: checkpoint.time,
          ...(lease
            ? {
                claim: {
                  status: live(state, value.id) ? "live" : "stale",
                  holder: lease.holder.session,
                  expiresAt: lease.expiresAt,
                },
              }
            : {}),
        });
      }
      return {
        items: items
          .toSorted(
            (a, b) =>
              Date.parse(b.time) - Date.parse(a.time) ||
              a.id.localeCompare(b.id),
          )
          .slice(0, 10),
      };
    }
    const id = ids.stored(input.id);
    const value = stored(get(state, id, input.id));
    const all = appended(state, `comment:${id}:`);
    const checkpoint = recovery(all);
    const comments = checkpoint
      ? all.slice(
          all.findIndex((record) => record.key === checkpoint.commentId) + 1,
        )
      : all;
    const claim = live(state, id);
    const budget = callBudget(state, ids, input.id);
    return {
      id: ids.shown(id),
      title: value.title,
      ...(value.body === undefined ? {} : { body: value.body }),
      ...(checkpoint ? { checkpoint } : {}),
      ...(claim ? { claim } : {}),
      delivers: appended(state, `link:${id}:`).filter(
        (record) =>
          (record.value as { relation?: string }).relation === "delivers",
      ),
      calls: {
        id: ids.shown(budget.id),
        used: budget.used,
        left: Math.max(0, 60 - budget.used),
        stopBy: new Date(budget.stop).toISOString(),
      },
      comments: comments.slice(-20),
      more: comments.length > 20,
    };
  },
  "issue.comments": ({ input, services, config }) => {
    const { state, id } = existingIssue(services, config, input.id);
    const all = appended(state, `comment:${id}:`);
    const last =
      input.cursor === undefined
        ? -1
        : all.findIndex((record) => record.key === input.cursor);
    if (input.cursor !== undefined && last === -1)
      fail("INPUT_INVALID", "Invalid comments cursor");
    const remaining = all.slice(last + 1);
    const limit = input.limit ?? remaining.length;
    let count = 0;
    for (let bytes = 0; count < Math.min(limit, remaining.length); count++) {
      bytes += jsonBytes(remaining[count]) + 1;
      if (count > 0 && bytes > COMMENTS_PAGE_BYTES) break;
    }
    const records = remaining.slice(0, count);
    return count < remaining.length
      ? {
          records,
          truncated: true,
          cursor: records.at(-1)!.key,
        }
      : { records };
  },
  "issue.events": ({ input, services, config }) => {
    const { state, id } = existingIssue(services, config, input.id);
    return { events: state.events(key(id)) };
  },
  "issue.dep": ({ input, services, config }) => {
    const { state, ids, id } = issueTarget(services, config, input.id);
    const value = stored(get(state, id, input.id));
    const target = ids.stored(input.target);
    const dependsOn =
      input.action === "add"
        ? [...new Set([...value.dependsOn, target])]
        : value.dependsOn.filter((dependency) => dependency !== target);
    if (dependsOn.length > 256)
      fail("INPUT_INVALID", "At most 256 dependencies are allowed");
    return update(
      state,
      { id, expectRevision: input.expectRevision, dependsOn },
      ids,
      input.id,
    );
  },
  "issue.link": ({ input, services, config }) => {
    const { state, id } = existingIssue(services, config, input.id);
    if (!/^https?:\/\/[^\s/]+(?:\/[^\s]*)?$/.test(input.url))
      fail("INPUT_INVALID", "Links require an http or https URL");
    return appendNext(state, `link:${id}:`, { ...input, id }, key(id));
  },
  "issue.links": ({ input, services, config }) => {
    if ("url" in input) {
      const { state, ids } = bind(services, config);
      return {
        records: state.list("link:").flatMap((record) => {
          const link = record.value as LinkInput;
          return link.url === input.url
            ? [{ ...record, value: { ...link, id: ids.shown(link.id) } }]
            : [];
        }),
      };
    }
    const { state, id } = existingIssue(services, config, input.id);
    return { records: appended(state, `link:${id}:`) };
  },
  "issue.lint": ({ services, config }) => {
    const { state, ids } = bind(services, config);
    const problems: string[] = [];
    const records = state.list("issue:");
    const graph = dependencyGraph(state, records);
    for (const record of records) {
      const value = stored(record);
      const id = ids.shown(value.id);
      if (value.kind !== undefined && !kinds.includes(value.kind))
        problems.push(`${id}: unknown kind`);
      if (!graph.check(value.id))
        problems.push(`${id}: missing or cyclic dependency`);
      const parent =
        value.parent === undefined ? undefined : graph.read(value.parent);
      if (value.parent !== undefined && !parent)
        problems.push(`${id}: missing parent`);
      if (value.status !== "open") continue;
      if (parent && stored(parent).status === "closed")
        problems.push(
          `${id}: parent ${ids.shown(stored(parent).id)} is closed`,
        );
      for (const group of (config as WorkConfig | undefined)?.labels
        ?.required ?? []) {
        const count = value.labels.filter((label) =>
          group.prefix !== undefined
            ? label.startsWith(group.prefix)
            : group.oneOf.includes(label),
        ).length;
        if (count !== 1)
          problems.push(
            `${id}: expected exactly one label from ${group.prefix ?? group.oneOf.join(", ")}; found ${count}`,
          );
      }
    }
    return { problems };
  },
};
for (const name of FROZEN_WRITES) {
  const table = operations as unknown as Record<
    string,
    (...args: [HandlerCall<never>, ...unknown[]]) => unknown
  >;
  const run = table[name]!;
  table[name] = (call, ...rest) =>
    run({ ...call, services: refuseFrozen(call.services) }, ...rest);
}
Object.defineProperties(operations, {
  localStop: {
    value: (record: StateRecord | undefined, id: string, config: unknown) => {
      const flags = globalValue(record);
      return limitsOf(config).enabled &&
        (flags.stopAll ?? flags.stopped[id] ?? flags.frozen) === undefined
        ? "running"
        : "stopped";
    },
  },
  limitsOf: { value: limitsOf },
  briefProblems: { value: briefProblems },
  laneRegistry: { value: laneRegistry },
  briefPath: { value: briefPath },
});
module.exports = operations;
