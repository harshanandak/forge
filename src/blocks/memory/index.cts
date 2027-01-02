// Notes live at one of two levels. Device notes are in the device store and are visible from every
// project on the device. Project notes are in the caller's project store and are visible only inside
// that project; another project reads them only by naming the project, and gets them read-only.
// A note's id carries its level and origin (device/note-3, project/<project id>/note-3), so the
// same number at two levels never names the same note. Decisions live in the project store.
import type {
  BatchEntry,
  ExtendedStateClient,
  StateClient,
  StateRecord,
} from "../../contract/author.ts";
import type {
  PeerLookup,
  ProjectIdentity,
  ProjectStoreOptions,
  StoreLevels,
} from "../../assembly/levels.ts";
import type { RetryStateClient } from "../../assembly/state-client.ts";
import type { DocumentTerms } from "../../contract/note-match.ts";
import type {
  MemorySearchIndex,
  FtsHit,
} from "../../ports/memory-search-index.ts";
import type {
  DocSyncEnvironment,
  DocSyncProcess,
  PrEvidence,
} from "./pr-evidence.ts";

declare const fail: (
  code: string,
  message: string,
  details?: {
    readonly observed?: unknown;
    readonly repair?: string;
    readonly retry?: "never" | "safe" | "reconcile_first";
    readonly expected?: unknown;
  },
) => never;

const { CLEARING_STATUSES, pullReference, verifyMergedPr } =
  require("./pr-evidence.ts") as typeof import("./pr-evidence.ts");
const { memoryDiff, memoryBlame } =
  require("./history.ts") as typeof import("./history.ts");
const {
  SNAPSHOT_REV_INVALID_MESSAGE,
  SNAPSHOT_REV_PATTERN,
  STALE_SNAPSHOT_MAX_ITEMS,
  computeSnapshotRev,
} =
  require("../../contract/snapshot-rev.ts") as typeof import("../../contract/snapshot-rev.ts");
const { VALID_TO_ERROR, isExpired, validUtcIso } =
  require("./validity.ts") as typeof import("./validity.ts");
const {
  conflictingNotes,
  countTerms,
  scoreDocuments,
  stem,
  termStatistics,
  terms,
  textMatcher,
} =
  require("../../contract/note-match.ts") as typeof import("../../contract/note-match.ts");

type Level = "device" | "project";
interface Services {
  readonly now?: () => number;
  readonly commandsFor?: (declaredOp: string) => readonly string[];
  /** The store of the operation's declared context: the device's, or the project's for decisions. */
  readonly state: ExtendedStateClient;
  /** The declared forge.project-state@1 slot: this host's project, and other projects read-only. */
  readonly levels: StoreLevels & {
    readonly deviceVerification?: boolean;
    snapshot?: (local: boolean) => Record<string, string>;
    legacy?: (
      local: boolean,
      key: string,
      stamp: string,
    ) => boolean | "damaged" | "baseline";
    seal?: (
      local: boolean,
      kept: Record<string, string>,
      check?: () => void,
    ) => void;
    remember?: (key: string, stamp: string) => void;
    memoryProblem?: (note: unknown) => string | undefined;
    confirmRule?: (ask: string) => Promise<boolean>;
  };
  readonly crypto: { randomUUID(): string; sha256(text: string): string };
  readonly process?: DocSyncProcess;
  readonly environment?: DocSyncEnvironment;
  readonly searchIndex?: MemorySearchIndex;
}
interface Untrusted {
  kind: "untrusted";
  source: string;
  receivedAt?: string;
  text: string;
}
interface Version {
  readonly importedSource?: string;
  readonly revision: number;
  readonly text: string;
  readonly at?: string | undefined;
  readonly approval?: Approval & { readonly at: string };
}
interface NoteValue {
  readonly importedSource?: string;
  readonly text: string;
  readonly createdAt?: string;
  readonly createdAtApprox?: true;
  readonly changedAt?: string;
  readonly textAt?: string;
  readonly ruleStamp?: string;
  readonly versionApproval?: Approval & { readonly at: string };
  readonly scope?: string;
  readonly validTo?: string;
  readonly kind?: "note" | "brainstorm";
  readonly date?: string;
  readonly rawTrail?: readonly string[];
  readonly tags: readonly string[];
  readonly links: readonly string[];
  readonly previous: readonly Version[];
  /** Metadata writes keep the current text's original revision without consuming retention. */
  readonly textRevision?: number;
  readonly replaces?: readonly string[];
  readonly restoredReplaces?: readonly string[];
  readonly restored?: {
    readonly id: string;
    readonly sourceId: string;
    readonly textSource?: string;
    readonly pending?: readonly string[];
  };
  /** The note this one was moved or copied from: the transfer's identity. */
  readonly from?: string;
  readonly deleted?: true;
  /** A request for the owner to forget this note; the note remains readable. */
  readonly proposedForget?: true;
  /** On a moved note's tombstone: where it went. */
  readonly movedTo?: string;
  /** Forget keeps recovery data private; readers never present this value. */
  readonly forgotten?: NoteValue;
  readonly approval?: Approval & { readonly at: string };
  /** Absent once accepted. A never-accepted owner-tagged note is proposed, then accepted or rejected. */
  readonly status?: "proposed" | "rejected" | "withdrawn";
  /** A revision of an accepted note that waits for the owner; the note's own fields stay served. */
  readonly proposal?: Proposal;
  /** Revisions the owner rejected or an agent withdrew, kept for history. */
  readonly rejectedProposals?: readonly Proposal[];
}
/** A proposal as an export carries it: its text is an untrusted-text object. */
interface RestoredProposal {
  readonly text: { readonly text: string };
  readonly scope?: string;
  readonly validTo?: string | null;
  readonly kind?: "note" | "brainstorm";
  readonly date?: string;
  readonly rawTrail?: readonly string[];
  readonly tags: readonly string[];
  readonly links: readonly string[];
  readonly at: string;
  readonly withdrawn?: {
    readonly by: string;
    readonly reason: { readonly text: string };
    readonly at: string;
  };
}
interface Proposal {
  readonly text: string;
  readonly scope?: string;
  readonly validTo?: string | null;
  readonly kind?: "note" | "brainstorm";
  readonly date?: string;
  readonly rawTrail?: readonly string[];
  readonly tags: readonly string[];
  readonly links: readonly string[];
  readonly at: string;
  /** Set when an agent took the proposal back; the owner never decided it. */
  readonly withdrawn?: {
    readonly by: string;
    readonly reason: string;
    readonly at: string;
  };
}
type Approval =
  | { readonly by: "owner"; readonly quote: string }
  | { readonly by: "agent"; readonly reason: string };
type Trust = "owner" | "agent" | "unreviewed";
interface NoteFields {
  readonly text?: string;
  /** On an edit, null clears the scope and absent keeps it. */
  readonly scope?: string | null;
  readonly validTo?: string | null;
  readonly kind?: "note" | "brainstorm";
  readonly date?: string;
  readonly rawTrail?: readonly string[];
  readonly tags?: readonly string[];
  readonly links?: readonly string[];
}
interface RejectedAlternative {
  readonly alternative: string;
  readonly reason: string;
}
interface DecisionValue {
  readonly id: string;
  readonly number: number;
  readonly title: string;
  readonly text: string;
  readonly consequences?: string;
  readonly premises?: readonly string[];
  readonly assumptions?: readonly string[];
  readonly evidence?: readonly string[];
  readonly rejectedAlternatives?: readonly RejectedAlternative[];
  readonly revisitTrigger?: string;
  readonly rawTrail?: readonly string[];
  readonly status: "proposed" | "adopted" | "superseded";
  readonly proposedAt?: string;
  readonly approval?: Approval & { readonly at: string };
  readonly supersedes?: string;
  readonly supersededBy?: string;
  readonly pendingDocTargets?: readonly string[];
}
interface DecisionFormat {
  readonly idPattern?: string;
  readonly highest?: number;
  readonly layout?: "file-per-record" | "single-file";
  readonly path?: string;
}
interface DocObligation {
  readonly decisionId: string;
  readonly decisionRevision: number;
  readonly target: string;
  readonly status: "pending" | "cleared";
  readonly supersedes?: string;
  readonly receipt?: string;
}
interface DocReceipt {
  readonly decisionId: string;
  readonly decisionRevision: number;
  readonly target: string;
  readonly pr: PrEvidence;
  readonly obligation: string;
}
/** What a caller gets when it does not say a level: refused, or a level chosen for it. */
type LevelDefault = "required" | "nearest" | "project" | "device";
interface MemoryConfig {
  readonly scope?: string;
  readonly conflictThreshold?: number;
  readonly decisions?: DecisionFormat;
  readonly approval?: {
    readonly ownerTags?: readonly string[];
    readonly adopt?: "owner" | "agent";
  };
  readonly levels?: {
    readonly human?: LevelDefault;
    readonly agent?: LevelDefault;
  };
}
/** What a destination records about a transfer into it. */
interface Transfer {
  readonly number: number;
  /** The copy's revision when the transfer wrote it. */
  readonly revision: number;
  /** The source revision the copy was taken from. */
  readonly sourceRevision: number;
}
type Origin =
  | { readonly level: "device" }
  | { readonly level: "project"; readonly project: ProjectIdentity };
/** One store of notes, with where it is and whether this call may change it. */
interface Source {
  readonly level: Level;
  readonly origin: Origin;
  /** The id prefix: device, or project/<project id>. */
  readonly prefix: string;
  readonly device?: ExtendedStateClient;
  readonly state: ExtendedStateClient;
  readonly readOnly: boolean;
}

// Keys carry zero-padded numbers, so key order is number order and a range of keys is a range of
// numbers. Every call reads one page of that range, never the whole store.
const NOTE_PREFIX = "note/";
const NOTE_END = "note/\u{10FFFF}";
const NOTE_COUNTER = "meta/note-counter";
const REPLACED_BY = "replaced-by/";
const TRANSFER_PREFIX = "transfer/";
const DECISION_PREFIX = "decision/";
const DECISION_END = "decision/\u{10FFFF}";
const DECISION_ID_PREFIX = "decision-id/";
const DECISION_COUNTER = "meta/decision-counter";
const DOC_OBLIGATION_PREFIX = "doc-sync/";
const DOC_RECEIPT_PREFIX = "doc-receipt/";
// The longest text that waits for an owner accept. The accept schema caps item text at the same
// 8000 characters, so a restored proposal can always be accepted unchanged.
const MAX_TEXT_CHARS = 8000;
const SEARCH_WINDOW = 1000;
const EXPORT_READ = 100;
// The runtime stops a block after one second and refuses output over 1 MiB. A write costs a few
// milliseconds and one operation is one commit, so a restore takes few notes; an export chunk is
// never larger than a restore.
const CHUNK_NOTES = 25;
const CHUNK_CHARS = 250_000;
const LIST_LIMIT = 200;
const LIST_BYTES = 1_000_000;
const NOTES_DEFAULT = 50;
const MAX_VERSIONS = 5;
const MAX_RETRIES = 8;
const RESTORE_RACE =
  "Another writer changed the memory store while this restore ran, so nothing was restored. Run the same restore again.";
const DEFAULT_LIMIT = 10;
const SNIPPET_LENGTH = 200;
const SIMILAR_LIMIT = 2;
const PROPOSALS_DEFAULT = 7;
const PROPOSALS_MAX = 10;
// A bare note-N is a note written before notes had levels: every one of those is a device note.
const NOTE_REF = /^(?:(device|project\/([0-9a-f]{16}))\/)?note-([0-9]{1,9})$/;
const LEGACY_REF = /^note-[0-9]{1,9}$/;

/** Neutralise the delimiters of the earlier text fence so quoted text cannot forge one. */
function neutralize(text: string): string {
  return text.split("⟦").join("(").split("⟧").join(")");
}
/** Everything a note or decision says was written by someone else, so it is returned as data. */
function fence(text: string, source: string, receivedAt?: string): Untrusted {
  const fenced: Untrusted = {
    kind: "untrusted",
    source,
    text: neutralize(text),
  };
  if (receivedAt !== undefined) fenced.receivedAt = receivedAt;
  return fenced;
}
type RuleFields = NoteValue | Proposal;
function ruleStamp(value: RuleFields) {
  return JSON.stringify([value.text, value.tags, value.scope, value.validTo]);
}
function confirmedRule(
  levels: Services["levels"],
  local: boolean,
  key: string,
  value: NoteValue,
) {
  const stamp = ruleStamp(value);
  return local ? levels.legacy?.(true, key, stamp) : value.ruleStamp === stamp;
}
function deviceRule(source: Source, value: NoteValue) {
  return source.level === "device" && value.tags.includes("rule")
    ? { ...value, ruleStamp: ruleStamp(value) }
    : value;
}
function rememberRule(
  services: Services,
  source: Source,
  key: string,
  value: NoteValue,
) {
  if (source.level === "project" && value.tags.includes("rule"))
    services.levels.remember?.(key, ruleStamp(value));
}
async function confirmRule(
  services: Services,
  action: string,
  value: RuleFields,
) {
  const shown = services.levels.memoryProblem?.(value)
    ? "(possible secret)"
    : ruleStamp(value);
  if (!(await services.levels.confirmRule?.(action + " " + shown)))
    fail(
      "HUMAN_REQUIRED",
      "No rule changes were written. Only the owner at a terminal can change a rule. Run the same forge memory command without approval and type the displayed code.",
    );
}
function inline(text: string) {
  return text
    .replace(/[\s\u0085]+/gu, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .trim();
}
function ownerTag(
  tags: readonly string[],
  config: MemoryConfig,
): string | undefined {
  if (tags.includes("rule")) return "rule";
  return tags.find((tag) =>
    (config.approval?.ownerTags ?? ["rule", "preference", "decision"]).includes(
      tag,
    ),
  );
}
const removedOwnerTags = (
  from: readonly string[],
  to: readonly string[],
  config: MemoryConfig,
) =>
  from
    .filter((tag) => !to.includes(tag) && ownerTag([tag], config) !== undefined)
    .sort();
interface Twins {
  /** An active or proposed owner-tagged note with exactly this text: nothing new is created. */
  readonly exact?: { id: string; state: "active" | "proposed" };
  /** Notes whose text is close but not the same: the new proposal is kept and these are named. */
  readonly similar: string[];
}
/**
 * Active or proposed owner-tagged notes in this store and scope that say what `text` says.
 * `except` skips the note being edited.
 */
function twinsOf(
  source: Source,
  text: string,
  scope: string | undefined,
  config: MemoryConfig,
  nowMs: number,
  except?: number,
): Twins {
  const similar: string[] = [];
  const matches = textMatcher(text);
  const tagged = (tags: readonly string[]) =>
    ownerTag(tags, config) !== undefined;
  let after = 0;
  for (;;) {
    const page = notePage(source, {
      after,
      limit: LIST_LIMIT,
      descending: false,
    });
    for (const { id, number, value } of page) {
      if (number === except || value.deleted === true) continue;
      const candidates: {
        text: string;
        scope: string | undefined;
        tags: readonly string[];
        state: "active" | "proposed";
      }[] = [];
      if (
        !isExpired(value, nowMs) &&
        (value.status === undefined || value.status === "proposed")
      )
        candidates.push({
          text: value.text,
          scope: value.scope,
          tags: value.tags,
          state: value.status === undefined ? "active" : "proposed",
        });
      if (
        value.proposal !== undefined &&
        !isExpired(
          {
            validTo:
              value.proposal.validTo === undefined
                ? value.validTo
                : (value.proposal.validTo ?? undefined),
          },
          nowMs,
        )
      )
        candidates.push({
          text: value.proposal.text,
          scope: value.proposal.scope,
          tags: value.proposal.tags,
          state: "proposed",
        });
      for (const candidate of candidates) {
        if (candidate.scope !== scope || !tagged(candidate.tags)) continue;
        const match = matches(candidate.text);
        if (match === "duplicate")
          return { exact: { id, state: candidate.state }, similar: [] };
        if (
          similar.length < SIMILAR_LIMIT &&
          !similar.includes(id) &&
          match === "overlap"
        )
          similar.push(id);
      }
    }
    const last = page.at(-1);
    if (page.length < LIST_LIMIT || !last) return { similar };
    after = last.number;
  }
}
function twinNotice(twin: { id: string; state: "active" | "proposed" }) {
  return twin.state === "active"
    ? `This rule is already active as ${twin.id}; nothing was added.`
    : `This rule is already proposed as ${twin.id}; nothing was added. It waits for the owner there.`;
}
/** The hint for a proposal that was kept. It names no ids, so a notice stays bounded; similarTo holds them. */
function similarity(similar: readonly string[]) {
  return similar.length === 0
    ? {}
    : {
        similarTo: [...similar],
        notice:
          "It is similar to the notes in similarTo; withdraw this one if it says the same thing.",
      };
}
// Characters the way a JSON schema maxLength counts them: code points, not UTF-16 units.
function overLimit(text: string): boolean {
  return (
    text.length > MAX_TEXT_CHARS && Array.from(text).length > MAX_TEXT_CHARS
  );
}
function approved(
  approval: Approval | undefined,
  operation: string,
  rule?: string,
): Approval & { at: string } {
  if (!approval || (rule !== undefined && approval.by !== "owner"))
    fail(
      "HUMAN_REQUIRED",
      `${operation} requires approval${rule === undefined ? "" : ` by owner for ${rule}`}. Ask the owner in the conversation, then retry with approval by owner and their words.`,
    );
  return { ...approval, at: new Date().toISOString() };
}
function audit(approval: NoteValue["approval"], source: string) {
  return approval === undefined
    ? {}
    : {
        approval: {
          by: approval.by,
          at: approval.at,
          ...(approval.by === "owner"
            ? { quote: fence(approval.quote, `${source}:approval`) }
            : { reason: fence(approval.reason, `${source}:approval`) }),
        },
      };
}

function conflict(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const detail = (error as { error?: { code?: unknown } }).error;
  return detail?.code === "REVISION_CONFLICT";
}
type GuardedStateClient = RetryStateClient & {
  put(
    key: string,
    value: unknown,
    options: { expectRevision: number; guard?: () => void },
  ): StateRecord;
  putMany(
    entries: readonly BatchEntry[],
    options?: { receiptKey?: string; guard?: () => void },
  ): readonly StateRecord[];
};
const retrying = (state: StateClient): GuardedStateClient =>
  state as GuardedStateClient;
async function decisionSnapshotGuard(
  services: Services,
  expectedRev: string | undefined,
): Promise<(() => void) | undefined> {
  if (expectedRev === undefined) return undefined;
  if (!SNAPSHOT_REV_PATTERN.test(expectedRev))
    fail("INPUT_INVALID", SNAPSHOT_REV_INVALID_MESSAGE);
  const own = await services.levels.project();
  if (!own)
    fail(
      "CONTEXT_MISSING",
      "No bound project id found for snapshot_rev check.",
    );
  const incarnation = own.projectId;
  return () => {
    const active: { id: string; revision: number }[] = [];
    for (const record of services.state.list(DECISION_PREFIX)) {
      const value = decisionOf(record);
      if (value.status === "adopted")
        active.push({ id: value.id, revision: record.revision });
    }
    const currentRev = computeSnapshotRev(
      incarnation,
      "local",
      active,
      (payload) => services.crypto.sha256(payload),
    );
    if (currentRev === expectedRev) return;
    const orderedIds = [...active]
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((d) => d.id);
    const shown = orderedIds.slice(0, STALE_SNAPSHOT_MAX_ITEMS);
    const omitted = orderedIds.length - shown.length;
    const listed = shown.length === 0 ? "none" : shown.join(", ");
    const more = omitted > 0 ? ` (+${omitted} more)` : "";
    fail(
      "STALE_SNAPSHOT",
      `Project snapshot changed (${currentRev}; active decisions: ${listed}${more}). Run forge preflight again, then retry with the new snapshot_rev.`,
      {
        retry: "reconcile_first",
        expected: expectedRev,
        observed: {
          snapshot_rev: currentRev,
          active_decision_ids: shown,
          ...(omitted > 0 ? { omitted } : {}),
        },
        repair:
          "Run forge preflight again, then retry with the new snapshot_rev.",
      },
    );
  };
}
function withDecisionSnapshot<T>(
  services: Services,
  expectedRev: string | undefined,
  run: (guard: (() => void) | undefined) => T,
): T | Promise<T> {
  if (expectedRev === undefined) return run(undefined);
  if (!SNAPSHOT_REV_PATTERN.test(expectedRev))
    fail("INPUT_INVALID", SNAPSHOT_REV_INVALID_MESSAGE);
  return decisionSnapshotGuard(services, expectedRev).then((guard) =>
    run(guard),
  );
}
/** The counter's last issued number and the revision to write it at. */
function readCounter(
  state: StateClient,
  key: string,
): { last: number; revision: number } {
  const current = state.get(key);
  return {
    last: current ? (current.value as { last: number }).last : 0,
    revision: current?.revision ?? 0,
  };
}
/**
 * Run a read-then-write that commits as one transaction. A competing writer that wins makes it
 * start again from fresh reads. Every write the block makes to one store is one such transaction,
 * so one operation costs one durable commit per store however many records it touches.
 */
function committed<T>(attempt: () => T): T {
  let last: unknown;
  for (let attempts = 0; attempts < MAX_RETRIES; attempts += 1) {
    try {
      return attempt();
    } catch (error) {
      if (!conflict(error)) throw error;
      last = error;
    }
  }
  throw last;
}

/**
 * Run a read-then-write once, as one transaction. Unlike committed, a lost race is not retried: the
 * caller is told nothing was written and reruns it against the new state, so it never silently
 * starts over and never overwrites what the other writer did.
 */
function attemptedOnce<T>(code: string, message: string, attempt: () => T): T {
  try {
    return attempt();
  } catch (error) {
    if (conflict(error)) fail(code, message);
    throw error;
  }
}

function moveCopy(
  source: Source,
  existing: StateRecord,
  value: NoteValue,
  id: string,
): NoteValue {
  const stamps = shown(source.state, existing, value);
  return {
    text: value.text,
    ...sourceFields(value),
    ...dates(source.state, existing, value),
    changedAt: contentTime(source.state, existing, value),
    textAt: stamps.at(-1)!.at,
    textRevision: value.textRevision ?? existing.revision,
    ...(value.approval ? { approval: value.approval } : {}),
    ...(value.versionApproval
      ? { versionApproval: value.versionApproval }
      : {}),
    ...(value.scope === undefined ? {} : { scope: value.scope }),
    ...(value.validTo === undefined ? {} : { validTo: value.validTo }),
    ...(value.kind === undefined ? {} : { kind: value.kind }),
    ...(value.date === undefined ? {} : { date: value.date }),
    ...(value.rawTrail === undefined ? {} : { rawTrail: value.rawTrail }),
    tags: value.tags,
    links: qualifiedLinks(value.links),
    previous: value.previous.map((version, i) => ({
      ...version,
      ...sourceFields(value, version.revision),
      at: stamps[i]!.at,
    })),
    from: qualified(id),
    ...(value.proposedForget === true ? { proposedForget: true as const } : {}),
    ...pending(value),
  };
}
/** An approved owner-tag removal replaces the note, so a stale proposal must not come back. */
function withoutProposal(value: NoteValue): NoteValue {
  const { proposal: _proposal, ...rest } = value;
  return rest;
}
/** What a copy must keep so a move never turns a proposal into an accepted note. */
function pending(value: NoteValue) {
  return {
    ...(value.status === undefined ? {} : { status: value.status }),
    ...(value.proposal === undefined ? {} : { proposal: value.proposal }),
    ...(value.rejectedProposals === undefined
      ? {}
      : { rejectedProposals: value.rejectedProposals }),
  };
}

function settledTransfer(
  target: Source,
  id: string,
  sourceRevision: number,
  recorded: Transfer | undefined,
  current: StateRecord | undefined,
  keep = false,
):
  | { readonly at: number; readonly settled: true; readonly edited?: true }
  | { readonly conflict: string }
  | undefined {
  if (!recorded) return undefined;
  const at = recorded.number;
  // A transfer of another source revision is a different transfer, never a retry.
  if (recorded.sourceRevision !== sourceRevision)
    return {
      conflict: `${qualified(id)} was copied to ${idIn(target, at)} from revision ${recorded.sourceRevision}, not ${sourceRevision}; nothing was written`,
    };
  // The same transfer again. Someone edited or forgot the copy since: it is never redone,
  // and a move retires its source only while the copy still holds the note.
  if (current && current.revision !== recorded.revision) {
    const live = (current.value as NoteValue).deleted !== true;
    return keep || live
      ? { at, settled: true, edited: true }
      : {
          conflict: `${idIn(target, at)} was forgotten after ${qualified(id)} was copied there; nothing was written`,
        };
  }
  if (current) return { at, settled: true };
  return undefined;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object" && value !== null)
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "undefined";
}

function numberKey(prefix: string, number: number): string {
  return `${prefix}${String(number).padStart(9, "0")}`;
}
function noteKey(number: number): string {
  return numberKey(NOTE_PREFIX, number);
}
function numberOf(record: StateRecord): number {
  return Number(record.key.slice(NOTE_PREFIX.length));
}
function idIn(source: Source, number: number): string {
  return `${source.prefix}/note-${number}`;
}
function cite(id: string, scope?: string): string {
  if (
    !id.startsWith("device/") ||
    !scope ||
    !/^[a-z0-9][a-z0-9._:-]{0,63}$/.test(scope) ||
    /^(general|device|project|[a-f0-9]{16,64})$/.test(scope)
  )
    return id;
  return scope + id.slice(6);
}

function readRef(state: ExtendedStateClient, id: string): string {
  const match = /^([^/]+)\/note-([0-9]{1,9})$/.exec(id);
  if (!match || match[1] === "device") return qualified(id);
  const number = Number(match[2]);
  const canonical = "device/note-" + number;
  const value = state.get(noteKey(number))?.value as NoteValue | undefined;
  const current = cite(canonical, value?.scope);
  if (current === canonical || match[1] !== value?.scope)
    fail("INPUT_INVALID", "Use " + current + " for this note.");
  return canonical;
}

/**
 * The one place an id from before levels is read: a bare note-N, stored in a link or given as
 * input, is the device note of that number. Everything the block returns or writes is qualified.
 */
function qualified(id: string): string {
  return LEGACY_REF.test(id) ? `device/${id}` : id;
}
function qualifiedLinks(links: readonly string[]): string[] {
  return [...new Set(links.map(qualified))];
}
/** A note id split into where it lives and its number. */
function parseRef(
  id: string,
): { level: Level; project?: string; number: number } | undefined {
  const match = NOTE_REF.exec(id);
  if (!match) return undefined;
  return match[2] === undefined
    ? { level: "device", number: Number(match[3]) }
    : { level: "project", project: match[2], number: Number(match[3]) };
}

function noteNumberIn(source: Source, id: string): number | undefined {
  return id.startsWith(source.prefix + "/") ? parseRef(id)?.number : undefined;
}

function deviceSource(state: ExtendedStateClient): Source {
  return {
    level: "device",
    origin: { level: "device" },
    prefix: "device",
    state,
    readOnly: false,
  };
}
function projectSource(
  identity: ProjectIdentity,
  state: ExtendedStateClient,
  readOnly: boolean,
): Source {
  return {
    level: "project",
    origin: {
      level: "project",
      project: { id: identity.id, name: identity.name },
    },
    prefix: `project/${identity.id}`,
    state,
    readOnly,
  };
}
/** The caller's own project, or undefined when it has none (or, on a read, no notes yet). */
async function ownProject(
  services: Services,
  options?: ProjectStoreOptions,
): Promise<Source | undefined> {
  const own = await services.levels.project(options);
  return (
    own && {
      ...projectSource(own.identity, own.state, false),
      device: services.state,
    }
  );
}
type Unreached =
  | { readonly ref: string; readonly status: "not_found" }
  | {
      readonly ref: string;
      readonly status: "unavailable";
      readonly project: ProjectIdentity;
    }
  | {
      readonly ref: string;
      readonly status: "ambiguous";
      readonly candidates: readonly ProjectIdentity[];
    };
/** Another project's notes, read-only: only ever reached because the caller named that project. */
async function pulled(
  services: Services,
  ref: string,
  idOnly = false,
): Promise<Source | Unreached> {
  const found: PeerLookup = await services.levels.peer(ref, false, idOnly);
  switch (found.status) {
    case "found":
      return projectSource(found.identity, found.state, true);
    case "not_found":
      return { ref, status: "not_found" };
    case "unavailable":
      return {
        ref,
        status: "unavailable",
        project: { id: found.identity.id, name: found.identity.name },
      };
    case "ambiguous":
      return {
        ref,
        status: "ambiguous",
        candidates: found.candidates.map((candidate) => ({
          id: candidate.id,
          name: candidate.name,
        })),
      };
  }
}
function isSource(value: Source | Unreached): value is Source {
  return "prefix" in value;
}
/** The store a note id names: the device, the caller's project, or (read-only) another project. */
async function sourceFor(
  services: Services,
  id: string,
): Promise<{ source: Source; number: number } | Unreached> {
  const ref = parseRef(id);
  if (!ref) return { ref: id, status: "not_found" };
  if (ref.level === "device")
    return { source: deviceSource(services.state), number: ref.number };
  const own = services.levels.inProject
    ? await ownProject(services, { existing: true })
    : undefined;
  if (
    own &&
    own.origin.level === "project" &&
    own.origin.project.id === ref.project
  )
    return { source: own, number: ref.number };
  const other = await pulled(services, ref.project!, true);
  return isSource(other) ? { source: other, number: ref.number } : other;
}
function unreached(found: object): found is Unreached {
  return "status" in found;
}
/** The store for a level this call writes to; a project level needs a project in the request. */
async function writeTarget(services: Services, level: Level): Promise<Source> {
  if (level === "device") return deviceSource(services.state);
  requireProject(services);
  const own = await ownProject(services);
  if (!own) fail("LEVEL_UNAVAILABLE", "The project store did not open");
  return own;
}
function requireProject(services: Services): void {
  if (!services.levels.inProject)
    fail(
      "LEVEL_UNAVAILABLE",
      'This host serves no project, so it cannot use level "project". Use level "device", or call from a host inside a project.',
    );
}
/** The level a new note goes to: the caller's own word, else the configured default for its kind. */
function chooseLevel(
  requested: Level | undefined,
  config: MemoryConfig,
  services: Services,
): Level {
  if (requested !== undefined) return requested;
  const policy = config.levels?.[services.levels.caller] ?? "required";
  if (policy === "device" || policy === "project") return policy;
  if (policy === "nearest")
    return services.levels.inProject ? "project" : "device";
  return fail(
    "LEVEL_REQUIRED",
    'Say which level this note belongs to: level "device" (this device, visible from every project) or level "project" (this project only).',
  );
}

function noteOf(
  source: Source,
  record: StateRecord,
): { id: string; number: number; value: NoteValue; record: StateRecord } {
  const number = numberOf(record);
  return {
    id: idIn(source, number),
    number,
    value: record.value as NoteValue,
    record,
  };
}
type Note = ReturnType<typeof noteOf>;
type Replacements = Map<string, Target[]>;
type Target = Pick<Note, "id" | "value">;
function replacementScope(replacer: NoteValue, target: NoteValue) {
  return replacer.scope === target.scope || replacer.scope === "general";
}

function restoredFrom(value: NoteValue, id: string, sourceId: string) {
  return value?.restored?.id === id && value.restored.sourceId === sourceId;
}

function replacementMatches(value: NoteValue, target: Target) {
  const restored = value.restored;
  if (!restored?.pending?.includes(target.id)) return true;
  const origin = restored.sourceId.slice(0, restored.sourceId.lastIndexOf("/"));
  return restoredFrom(
    target.value,
    restored.id,
    `${origin}/note-${parseRef(target.id)!.number}`,
  );
}

function indexNotes(notes: Note[], index: Replacements = new Map()) {
  for (const note of notes) {
    if (note.value?.deleted || note.value?.status) continue;
    for (const id of note.value?.replaces ?? []) {
      const entries = index.get(id);
      if (entries) entries.push(note);
      else index.set(id, [note]);
    }
  }
  return index;
}

function replacers(
  index: Replacements,
  note: Target,
  config: MemoryConfig,
  sameScope = false,
) {
  const candidates = index.get(note.id);
  if (!candidates || ownerTag(note.value.tags ?? [], config)) return [];
  return candidates
    .filter(
      ({ value }) =>
        (sameScope
          ? value.scope === note.value.scope
          : replacementScope(value, note.value)) &&
        replacementMatches(value, note),
    )
    .map(({ id }) => id)
    .sort();
}

function relations(index: Replacements, note: Target, config: MemoryConfig) {
  const replacedBy = replacers(index, note, config);
  return {
    ...replaceRefs(note.value),
    ...(replacedBy.length ? { replacedBy } : {}),
  };
}

function replaceRefs(value: NoteValue) {
  const replaces = value.replaces ?? value.restoredReplaces;
  return replaces ? { replaces } : {};
}

function readReplacements(
  source: Source,
  notes: readonly Note[],
  known?: readonly Note[],
) {
  const index: Replacements = new Map();
  if (!notes.length || !source.state.count(REPLACED_BY)) return index;
  const targets = new Set(notes.map((note) => note.number));
  const cached = known
    ? new Map(known.map((note) => [note.number, note]))
    : undefined;
  let first = notes[0]!.number;
  let last = first;
  for (const note of notes) {
    if (note.number < first) first = note.number;
    if (note.number > last) last = note.number;
  }
  let from = numberKey(REPLACED_BY, first);
  const to = numberKey(REPLACED_BY, last) + "~";
  const seen = new Set<number>();
  for (;;) {
    const page = source.state.listRange({ from, to, limit: LIST_LIMIT });
    for (const marker of page) {
      const target = Number(
        marker.key.slice(REPLACED_BY.length, REPLACED_BY.length + 9),
      );
      if (!targets.has(target)) continue;
      const number = marker.value as number;
      if (seen.has(number)) continue;
      seen.add(number);
      const existing = cached?.get(number);
      if (existing) {
        indexNotes([existing], index);
        continue;
      }
      const record = source.state.get(noteKey(number));
      if (record) indexNotes([noteOf(source, record)], index);
    }
    if (page.length < LIST_LIMIT) return index;
    from = page.at(-1)!.key + "/";
  }
}
function activeReplacer(source: Source, note: Note, config: MemoryConfig) {
  return replacers(readReplacements(source, [note]), note, config)[0];
}
function placeMove(
  services: Services,
  source: Source,
  target: Source,
  notes: readonly Note[],
  config: MemoryConfig,
  entries: readonly BatchEntry[],
) {
  if (!source.state.withWriter || !target.state.withoutBusyWait)
    return fail("UNAVAILABLE", "Moving notes requires writable local stores");
  const destination = target.state;
  const noWait = target.state.withoutBusyWait.bind(destination);
  return source.state.withWriter(() => {
    for (const note of notes) {
      if (source.state.get(note.record.key)?.revision !== note.record.revision)
        return fail(
          "REVISION_CONFLICT",
          "The source note changed during the move",
        );
      const replaced = activeReplacer(source, note, config);
      if (replaced) return replaced;
    }
    const writes = [...entries];
    const read: { key: string; expectRevision: number }[] = [];
    const copies = entries.filter((entry) => entry.key.startsWith(NOTE_PREFIX));
    notes.forEach((note, i) => {
      const pair = factFields(source, note.record);
      if (pair)
        transferFact(services, target, config, pair, copies[i]!, writes, read);
    });
    noWait(() => destination.putMany(writes, { readSet: read }));
    return undefined;
  });
}
const showCommand = (services: Services) =>
  services.commandsFor?.("memory.show")[0] ?? "forge memory show";
function movedPointer(to: string, services: Services) {
  const project = parseRef(to)?.project;
  return {
    status: "moved" as const,
    to,
    next: `Run ${showCommand(services)} ${to} from a host ${project ? `inside project ${project}` : "on this device"}.`,
  };
}
/** Follow only into this host's project, and never resolve a second tombstone. */
function followMoved(
  services: Services,
  source: Source,
  record: StateRecord,
  project?: Source,
) {
  const original = noteOf(source, record);
  const to = original.value.movedTo;
  if (!original.value.deleted || to === undefined)
    return { source, ...original };
  const ref = parseRef(to);
  if (
    !project ||
    ref?.level !== "project" ||
    project.prefix !== `project/${ref.project}`
  )
    return movedPointer(to, services);
  const destination = project.state.get(noteKey(ref.number));
  if (!destination) return movedPointer(to, services);
  const note = noteOf(project, destination);
  if (note.value.deleted && note.value.movedTo !== undefined)
    return movedPointer(note.value.movedTo, services);
  return { source: project, ...note, movedFrom: original.id };
}
/**
 * One page of note records (tombstones included) from a range of note numbers. At most `limit`
 * records are read from the store, whatever the store holds.
 */
function notePage(
  source: Source,
  options: {
    readonly after?: number;
    readonly before?: number;
    readonly limit: number;
    readonly descending: boolean;
  },
): { id: string; number: number; value: NoteValue; record: StateRecord }[] {
  return source.state
    .listRange({
      from: noteKey((options.after ?? 0) + 1),
      to: options.before === undefined ? NOTE_END : noteKey(options.before),
      limit: options.limit,
      descending: options.descending,
    })
    .map((record) => noteOf(source, record));
}
/** Where a note lives, as every response labels it. */
function label(source: Source) {
  return {
    level: source.level,
    origin: source.origin,
    ...(source.readOnly ? { readOnly: true as const } : {}),
  };
}
/**
 * The versions a reader can ask for: the current one and each earlier text still kept, from the
 * note's own record, so a response never waits on the event log.
 */
function versionsOf(
  record: StateRecord,
  value: NoteValue,
): Omit<Version, "text">[] {
  return [
    ...value.previous,
    {
      ...sourceFields(value),
      revision: value.textRevision ?? record.revision,
      at:
        value.textAt ??
        (value.textRevision === undefined ? record.updatedAt : undefined),
      ...(value.versionApproval ? { approval: value.versionApproval } : {}),
    },
  ];
}
function trustOf(
  record: StateRecord,
  value: NoteValue,
  revision?: number,
): Trust {
  if (value.status !== undefined) return "unreviewed";
  const current =
    revision === undefined ||
    (revision === record.revision &&
      !value.previous.some((entry) => entry.revision === revision)) ||
    revision === value.textRevision;
  const approval = current
    ? value.versionApproval
    : value.previous.find((entry) => entry.revision === revision)?.approval;
  return approval?.by ?? "unreviewed";
}
function proposalText(proposal: Proposal, id: string) {
  return { text: proposal.text, source: `memory:${id}:proposal` };
}
function searchText(
  { id, record, value }: Note,
  wanted: readonly string[],
  match?: "accepted" | "pending",
): { text: string; source: string; trust: Trust } {
  return value.proposal !== undefined &&
    (match === "pending" ||
      (match === undefined &&
        !terms(value.text).some((term) => wanted.includes(stem(term)))))
    ? { ...proposalText(value.proposal, id), trust: "unreviewed" }
    : {
        text: value.text,
        source: noteSourceId(value, id),
        trust: trustOf(record, value),
      };
}
function evidence(value: NoteValue) {
  return value.status === "proposed" && !value.tags.includes("rule")
    ? { evidence: "saved without the owner's confirmation" as const }
    : {};
}
function importedSource(value: NoteValue, revision?: number) {
  const older = value.previous.find((entry) => entry.revision === revision);
  const source = older ? older.importedSource : value.importedSource;
  if (source || !value.restored) return source;
  const first = value.previous[0];
  if (first) {
    if (first.revision !== 1) return undefined;
    for (const version of value.previous) {
      if (version.text !== first.text) return undefined;
      if (version === older) break;
    }
    if (!older && value.text !== first.text) return undefined;
  }
  return value.restored.textSource ?? `memory:${value.restored.sourceId}`;
}

function sourceFields(value: NoteValue, revision?: number) {
  const source = importedSource(value, revision);
  return source ? { importedSource: source } : {};
}

function noteSourceId(value: NoteValue, id: string, revision?: number) {
  return importedSource(value, revision) ?? `memory:${id}`;
}
function present(
  source: Source,
  id: string,
  record: StateRecord,
  value: NoteValue,
  text: string,
  versions = shown(source.state, record, value),
  movedFrom?: string,
  replacedBy: string[] = [],
  servedRevision?: number,
) {
  return {
    id,
    cite: cite(id, value.scope),
    ...(replacedBy.length ? { replacedBy } : {}),
    ...label(source),
    revision: record.revision,
    trust: trustOf(record, value, servedRevision),
    ...evidence(value),
    ...(value.scope === undefined ? {} : { scope: value.scope }),
    ...(value.validTo === undefined ? {} : { validTo: value.validTo }),
    ...(value.kind === undefined ? {} : { kind: value.kind }),
    ...(value.date === undefined ? {} : { date: value.date }),
    ...(value.rawTrail === undefined ? {} : { rawTrail: [...value.rawTrail] }),
    tags: [...value.tags],
    ...replaceRefs(value),
    links: qualifiedLinks(value.links),
    ...(value.from === undefined ? {} : { from: value.from }),
    ...(movedFrom === undefined ? {} : { movedFrom }),
    ...(value.proposedForget === true ? { proposedForget: true as const } : {}),
    ...(value.status === undefined ? {} : { status: value.status }),
    ...(value.proposal === undefined
      ? {}
      : { proposal: shownProposal(value.proposal, id) }),
    ...(value.rejectedProposals?.length
      ? {
          rejectedProposals: value.rejectedProposals.map((entry) =>
            shownProposal(entry, id),
          ),
        }
      : {}),
    text: fence(
      text,
      noteSourceId(value, id, servedRevision),
      record.updatedAt,
    ),
    updatedAt: record.updatedAt,
    ...dates(source.state, record, value),
    versions,
    ...audit(value.approval, `memory:${id}`),
  };
}
function row(source: Source, { id, record, value }: Note) {
  return {
    id,
    cite: cite(id, (record.value as NoteValue).scope),
    ...label(source),
    revision: record.revision,
    trust: trustOf(record, value),
    ...evidence(value),
    ...(value.scope === undefined ? {} : { scope: value.scope }),
    ...(value.validTo === undefined ? {} : { validTo: value.validTo }),
    tags: [...value.tags],
    ...(value.proposedForget === true ? { proposedForget: true as const } : {}),
    ...(value.status === undefined ? {} : { status: value.status }),
    ...(value.proposal === undefined ? {} : { pendingProposal: true as const }),
    updatedAt: record.updatedAt,
    ...dates(source.state, record, value),
  };
}
function shownProposal(proposal: Proposal, id: string) {
  const { text, source } = proposalText(proposal, id);
  return {
    text: fence(text, source, proposal.at),
    ...(proposal.scope === undefined ? {} : { scope: proposal.scope }),
    ...(proposal.validTo === undefined ? {} : { validTo: proposal.validTo }),
    ...(proposal.kind === undefined ? {} : { kind: proposal.kind }),
    ...(proposal.date === undefined ? {} : { date: proposal.date }),
    ...(proposal.rawTrail === undefined
      ? {}
      : { rawTrail: [...proposal.rawTrail] }),
    tags: [...proposal.tags],
    links: qualifiedLinks(proposal.links),
    at: proposal.at,
    ...(proposal.withdrawn === undefined
      ? {}
      : {
          withdrawn: {
            by: proposal.withdrawn.by,
            reason: fence(
              proposal.withdrawn.reason,
              `memory:${id}:withdrawn`,
              proposal.withdrawn.at,
            ),
            at: proposal.withdrawn.at,
          },
        }),
  };
}

/** Legacy versions lack durable times; each missing stamp uses one indexed history lookup. */
function shown(
  state: ExtendedStateClient,
  record: StateRecord,
  value: NoteValue,
  includeApproval = true,
) {
  return versionsOf(record, value).map(({ revision, at, approval }) => {
    const event =
      at === undefined
        ? state.history({ key: record.key, before: revision + 1, limit: 1 })[0]
        : undefined;
    return {
      revision,
      at: at ?? (event?.revision === revision ? event.at : record.updatedAt),
      ...(includeApproval
        ? audit(approval, `memory:${record.key}:version-${revision}`)
        : {}),
    };
  });
}
function dates(
  state: ExtendedStateClient,
  record: StateRecord,
  value: NoteValue,
) {
  return {
    createdAt:
      value.createdAt ??
      shown(state, record, value, false)[0]?.at ??
      record.updatedAt,
    ...(value.createdAt === undefined || value.createdAtApprox
      ? { createdAtApprox: true as const }
      : {}),
  };
}
function contentTime(
  state: ExtendedStateClient,
  record: StateRecord,
  value: NoteValue,
) {
  if (value.changedAt !== undefined) return value.changedAt;
  let changed = dates(state, record, value).createdAt;
  let previous: string | undefined;
  for (const { revision } of versionsOf(record, value)) {
    const event = state.history({
      key: record.key,
      before: revision + 1,
      limit: 1,
    })[0];
    const snapshot = event?.data as NoteValue | undefined;
    if (event?.revision !== revision || !snapshot) continue;
    const content = canonical([snapshot.text, snapshot.tags, snapshot.scope]);
    if (previous !== undefined && content !== previous) changed = event.at;
    previous = content;
  }
  return changed;
}
async function ftsQuerySources(
  searchIndex: MemorySearchIndex,
  sources: readonly Source[],
  bounds: readonly number[],
  rawTerms: readonly string[],
  limit: number,
  offset: number,
) {
  const read = (source: Source, after: number, limit: number) => {
    const page = notePage(source, { after, limit, descending: false });
    const docs = page
      .filter((n) => n.value.deleted !== true)
      .map((n) => ({
        number: n.number,
        text: n.value.text,
        tags: n.value.tags,
        ...(n.value.proposal === undefined
          ? {}
          : {
              proposalText: n.value.proposal.text,
              proposalTags: n.value.proposal.tags,
            }),
      }));
    return {
      docs,
      lastNumber: page.at(-1)?.number ?? after,
      done: page.length < limit,
    };
  };
  const pinned: number[] = [];
  const records: Note[][] = [];
  let scanned = 0;
  const matches = new Map<string, FtsHit>();
  let hasMore = false;
  for (let index = 0; index < sources.length; index += 1) {
    const source = sources[index]!;
    const bound = bounds[index]!;
    if (bound === -1) {
      pinned.push(-1);
      records.push([]);
      continue;
    }
    const req = {
      terms: rawTerms,
      limit,
      offset,
      ...(bound > 0 ? { maxNumberExclusive: bound } : {}),
    };
    let outcome = await searchIndex.query(source.prefix, req);
    if (outcome.status === "stale") {
      if (
        !(await searchIndex.sync(source.prefix, (a, l) => read(source, a, l)))
      )
        return undefined;
      outcome = await searchIndex.query(source.prefix, req);
    }
    if (outcome.status !== "ok") return undefined;
    scanned += outcome.scanned;
    hasMore ||= outcome.hasMore;
    pinned.push(
      bound !== 0 ? bound : outcome.maxNumber > 0 ? outcome.maxNumber + 1 : -1,
    );
    const live: Note[] = [];
    let purged = false;
    const numbers = outcome.hits.map((hit) => hit.number);
    const first = Math.min(...numbers);
    const last = Math.max(...numbers);
    const span = last - first + 1;
    const range =
      numbers.length > 1 && span <= Math.min(SEARCH_WINDOW, numbers.length * 2)
        ? new Map(
            notePage(source, {
              after: first - 1,
              limit: span,
              descending: false,
            }).map((note) => [note.number, note.record]),
          )
        : undefined;
    for (const hit of outcome.hits) {
      const record = range
        ? range.get(hit.number)
        : source.state.get(noteKey(hit.number));
      if (!record) continue;
      const note = noteOf(source, record);
      if (note.value.deleted === true) {
        if (!purged) {
          purged = true;
          await searchIndex.purge(source.prefix);
        }
        continue;
      }
      matches.set(note.id, hit);
      live.push(note);
    }
    records.push(live);
  }
  return { records, scanned, matches, pinned, hasMore };
}

function addedNote(source: Source, record: StateRecord, config: MemoryConfig) {
  const { id, value } = noteOf(source, record);
  const tag =
    value.status === "proposed" ? ownerTag(value.tags, config) : undefined;
  return {
    status: "added" as const,
    id,
    note: present(source, id, record, value, value.text),
    ...(tag === undefined
      ? {}
      : {
          notice: `${cite(id, value.scope)} has the owner tag ${tag}, so it waits for the owner and is not served yet. Owner tags are for directional choices only; settled implementation facts and procedures use the tag fact, procedure or reference and apply at once. Withdraw a duplicate with memory.withdraw. The owner accepts with memory.accept: copy id, revision and text from memory.show ${cite(id, value.scope)}, then ${tag === "rule" ? "run forge memory accept --input with those items at a terminal and type the code" : "follow the approval request"}.`,
        }),
  };
}
interface Fact {
  subject: string;
  predicate: string;
  number: number;
  revision: number;
}

const dayMs = 86_400_000;

function verificationTime(
  state: ExtendedStateClient,
  key: string,
  record: StateRecord,
) {
  const mark = state.count(key)
    ? (state.get(key)?.value as
        { revision: number; last_verified_at: number } | undefined)
    : undefined;
  return mark?.revision === record.revision &&
    Number.isFinite(mark.last_verified_at)
    ? mark.last_verified_at
    : undefined;
}

function verifiedAt(source: Source, number: number, record: StateRecord) {
  const local = verificationTime(
    source.state,
    numberKey("verified/", number),
    record,
  );
  const device =
    source.device &&
    verificationTime(
      source.device,
      numberKey(`verified/${source.prefix}/`, number),
      record,
    );
  return device === undefined ? local : Math.max(local ?? device, device);
}

function verification(source: Source, note: Note) {
  const at = verifiedAt(source, note.number, note.record);
  return at === undefined ? {} : { last_verified_at: at };
}

function freshness(
  source: Source,
  { record, value, number }: Note,
  now: number,
) {
  if (value.tags?.includes("rule")) return {};
  const changed = Date.parse(contentTime(source.state, record, value));
  if (now < changed + 90 * dayMs) return { next: changed + 90 * dayMs };
  if (!Number.isFinite(changed)) return {};
  const verified = verifiedAt(source, number, record);
  const checked =
    verified !== undefined ? Math.max(changed, verified) : changed;
  if (now < checked + 90 * dayMs) return { next: checked + 90 * dayMs };
  if (now < checked + 180 * dayMs)
    return { age: "stale" as const, next: checked + 180 * dayMs };
  return { age: "archived" as const };
}

function currentFact(state: ExtendedStateClient, record: StateRecord) {
  const number = numberOf(record);
  const key = numberKey("fact-index/", number);
  if (!state.count(key)) return;
  const pointer = state.get(key)?.value;
  if (typeof pointer !== "string" || !pointer.startsWith("fact/")) return;
  const row = state.get(pointer);
  const fact = row?.value as Fact | undefined;
  if (row && fact?.number === number && fact.revision === record.revision)
    return { row, fact };
}

function factFields(source: Source, record: StateRecord) {
  const current = currentFact(source.state, record);
  if (current) {
    const { subject, predicate } = current.fact;
    return { subject, predicate };
  }
}

function transferFact(
  services: Services,
  target: Source,
  config: MemoryConfig,
  pair: { subject?: string; predicate?: string },
  entry: BatchEntry & { value: unknown },
  entries: BatchEntry[],
  read: { key: string; expectRevision: number }[],
) {
  const { subject, predicate } = pair;
  if (subject === undefined && predicate === undefined) return;
  const value = entry.value as NoteValue;
  if (
    !subject ||
    !predicate ||
    [subject, predicate].some(
      (name) =>
        typeof name !== "string" ||
        !name.trim() ||
        [...name].length > 120 ||
        /[\p{Cc}\p{Zl}\p{Zp}]/u.test(name),
    ) ||
    value.status ||
    value.proposal ||
    value.tags.includes("rule") ||
    ownerTag(value.tags, config)
  )
    return fail(
      "INPUT_INVALID",
      "Only ordinary facts with valid subject and predicate can be transferred.",
    );
  const number = Number(entry.key.slice(NOTE_PREFIX.length));
  const key =
    "fact/" +
    services.crypto.sha256(JSON.stringify([value.scope, subject, predicate]));
  const row = target.state.get(key);
  const current = row?.value as Fact | undefined;
  if (entries.some((item) => item.key === key))
    return fail(
      value.restored ? "RESTORE_CONFLICT" : "TRANSFER_CONFLICT",
      "Duplicate fact in transfer.",
    );
  if (current) {
    const record = target.state.get(noteKey(current.number));
    const old = record?.value as NoteValue | undefined;
    if (
      record &&
      old &&
      !old.deleted &&
      record.revision === current.revision &&
      old.scope === value.scope
    ) {
      if (
        current.number >= number ||
        old.tags.includes("rule") ||
        ownerTag(old.tags, config) ||
        !value.changedAt ||
        !(
          Date.parse(value.changedAt) >
          Date.parse(contentTime(target.state, record, old))
        ) ||
        old.text === value.text
      )
        return fail(
          value.restored ? "RESTORE_CONFLICT" : "TRANSFER_CONFLICT",
          "The destination already has a conflicting fact.",
        );
      const previous = idIn(target, current.number);
      if (!value.replaces?.includes(previous)) {
        const replaces = [...(value.replaces ?? []), previous];
        if (replaces.length > 8)
          return fail(
            "INPUT_INVALID",
            "A note can replace at most eight notes",
          );
        entry.value = { ...value, replaces };
        entries.push({
          key: numberKey(numberKey(REPLACED_BY, current.number) + "/", number),
          value: number,
          expectRevision: 0,
        });
      }
      read.push({ key: record.key, expectRevision: record.revision });
    }
  }
  entries.push(
    {
      key,
      value: {
        subject,
        predicate,
        number,
        revision: entry.expectRevision + 1,
      } satisfies Fact,
      expectRevision: row?.revision ?? 0,
    },
    { key: numberKey("fact-index/", number), value: key, expectRevision: 0 },
  );
}

function isShownInScope(
  note: Target,
  index: Replacements,
  config: MemoryConfig,
  nowMs: number,
  validTo?: string,
) {
  const { deleted, status } = note.value;
  return (
    !deleted &&
    status !== "rejected" &&
    status !== "withdrawn" &&
    !isExpired({ validTo }, nowMs) &&
    !replacers(index, note, config, true).length
  );
}
function checkNewNote(
  source: Source,
  value: NoteValue,
  config: MemoryConfig,
  nowMs: number,
  except?: number,
) {
  const exact: { note: Note; validTo: string | undefined }[] = [];
  const matches = textMatcher(value.text);
  const wanted = new Set(terms(value.text).map(stem));
  const replacements: Replacements = new Map();
  const overlaps = new Set<Note>();
  const previews = new Map<Note, NoteValue | Proposal>();
  const documents: (DocumentTerms & { note: Note })[] = [];
  const readSet: { key: string; expectRevision: number }[] = [];
  let after = 0;
  for (;;) {
    const page = notePage(source, {
      after,
      limit: LIST_LIMIT,
      descending: false,
    });
    indexNotes(page, replacements);
    for (const note of page) {
      const { record, value: old } = note;
      readSet.push({ key: record.key, expectRevision: record.revision });
      if (old.deleted || note.number === except) continue;
      const texts: string[] = [];
      for (const candidate of [old, old.proposal]) {
        if (candidate === undefined || candidate.scope !== value.scope)
          continue;
        const validTo =
          candidate.validTo === undefined
            ? old.validTo
            : (candidate.validTo ?? undefined);
        if (isExpired({ validTo }, nowMs)) continue;
        const match = matches(candidate.text);
        if (match === "duplicate") exact.push({ note, validTo });
        if (!previews.has(note) || match === "overlap" || match === "duplicate")
          previews.set(note, candidate);
        if (match === "overlap") overlaps.add(note);
        texts.push(candidate.text, ...candidate.tags);
      }
      if (texts.length)
        documents.push({ note, ...countTerms(texts.join(" "), wanted) });
    }
    const last = page.at(-1);
    if (page.length < LIST_LIMIT || last === undefined) break;
    after = last.number;
  }
  const shown = (n: Target, v?: string) =>
    isShownInScope(n, replacements, config, nowMs, v);
  const matchExact = exact.find((e) => shown(e.note, e.validTo))?.note;
  const scored = scoreDocuments(
    documents,
    termStatistics(documents, wanted),
  ).filter(
    ({ document }) => !replacers(replacements, document.note, config).length,
  );
  const conflicts = conflictingNotes(
    scored,
    overlaps,
    config.conflictThreshold,
  );
  if (except !== undefined && matchExact) conflicts.unshift(matchExact);
  const similar = [...new Set(conflicts)].slice(0, 3).map((note) => {
    const { id } = note;
    const value = previews.get(note)!;
    return {
      id,
      cite: cite(id, note.value.scope),
      firstLine: fence(
        value.text.split(/[\r\n\u0085\u2028\u2029]/u, 1)[0]!,
        `memory:${id}`,
        "at" in value ? value.at : value.changedAt,
      ),
      scope: value.scope ?? null,
    };
  });
  const hints = similar.length ? { similar } : {};
  return { readSet, exact: matchExact?.id, replacements, hints };
}
function snippet(text: string, query: readonly string[]): string {
  const lower = text.toLowerCase();
  let at = -1;
  for (const term of query) {
    const found = lower.indexOf(term);
    if (found !== -1 && (at === -1 || found < at)) at = found;
  }
  const start = Math.max(0, at - 40);
  const cut = text.slice(start, start + SNIPPET_LENGTH);
  return `${start > 0 ? "…" : ""}${cut}${start + SNIPPET_LENGTH < text.length ? "…" : ""}`;
}

function serializedBytes(value: unknown): number {
  const text = JSON.stringify(value);
  let bytes = 0;
  for (const character of text) {
    const point = character.codePointAt(0)!;
    bytes += point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
  }
  return bytes;
}
function validDay(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= days[month - 1]!;
}
function slug(title: string): string {
  const words = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return words.slice(0, 60).replace(/-+$/g, "") || "decision";
}
function formatId(pattern: string, number: number): string {
  const first = pattern.search(/N+$/);
  const width = pattern.length - first;
  const digits = String(number);
  if (digits.length > width)
    fail(
      "INPUT_INVALID",
      `Decision number ${number} does not fit idPattern ${pattern}. Set /blocks/memory/config/decisions/idPattern to a wider pattern such as ${pattern}N.`,
    );
  return pattern.slice(0, first) + digits.padStart(width, "0");
}
function decisionOf(record: StateRecord): DecisionValue {
  return record.value as DecisionValue;
}
function decisionRow(state: ExtendedStateClient, record: StateRecord) {
  const value = decisionOf(record);
  return {
    id: value.id,
    number: value.number,
    status: value.status,
    revision: record.revision,
    title: fence(value.title, `decision:${value.id}`, record.updatedAt),
    updatedAt: record.updatedAt,
    proposedAt:
      value.proposedAt ??
      state.history({
        key: record.key,
        before: 2,
        limit: 1,
      })[0]?.at ??
      record.updatedAt,
    ...(value.status === "adopted"
      ? { adoptedAt: value.approval?.at ?? record.updatedAt }
      : {}),
    ...(value.premises === undefined ? {} : { premises: [...value.premises] }),
    ...(value.assumptions === undefined
      ? {}
      : { assumptions: [...value.assumptions] }),
    ...(value.evidence === undefined ? {} : { evidence: [...value.evidence] }),
    ...(value.rejectedAlternatives === undefined
      ? {}
      : {
          rejectedAlternatives: value.rejectedAlternatives.map((entry) => ({
            ...entry,
          })),
        }),
    ...(value.revisitTrigger === undefined
      ? {}
      : { revisitTrigger: value.revisitTrigger }),
    ...(value.rawTrail === undefined ? {} : { rawTrail: [...value.rawTrail] }),
    ...(value.supersedes ? { supersedes: value.supersedes } : {}),
    ...(value.supersededBy ? { supersededBy: value.supersededBy } : {}),
    ...(value.pendingDocTargets?.length
      ? { pendingDocTargets: [...value.pendingDocTargets] }
      : {}),
    ...audit(value.approval, `decision:${value.id}`),
  };
}
function normalizeDocTargets(raw: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  for (const item of raw ?? []) {
    if (!item.trim() || /[\0\\]|^\/|\/$|^[A-Za-z]:/.test(item))
      fail("INPUT_INVALID", "Invalid doc target path");
    const parts = item.split("/").filter((part) => {
      if (part === ".." || part === "")
        fail("INPUT_INVALID", "Invalid doc target path");
      return part !== ".";
    });
    if (!parts.length) fail("INPUT_INVALID", "Invalid doc target path");
    seen.add(parts.join("/"));
  }
  return [...seen];
}

const obligationOf = (record: StateRecord) => record.value as DocObligation;
const receiptOf = (record: StateRecord) => record.value as DocReceipt;
function normalizedChangedPath(path: string): string | undefined {
  try {
    return normalizeDocTargets([path])[0];
  } catch {
    return undefined;
  }
}

function decisionById(
  state: ExtendedStateClient,
  id: string,
): StateRecord | undefined {
  const index = state.get(`${DECISION_ID_PREFIX}${id}`);
  return index
    ? state.get(
        numberKey(DECISION_PREFIX, (index.value as { number: number }).number),
      )
    : undefined;
}
function decisionText(value: DecisionValue, status: string): string {
  const list = (heading: string, items: readonly string[] | undefined) =>
    items === undefined || items.length === 0
      ? []
      : ["", heading, "", ...items.map((item) => `- ${item}`)];
  return [
    `${value.id}: ${value.title}`,
    "",
    `Status: ${status}`,
    "",
    value.text,
    ...(value.consequences === undefined
      ? []
      : ["", "Consequences", "", value.consequences]),
    ...list("Premises", value.premises),
    ...list("Assumptions", value.assumptions),
    ...list("Evidence", value.evidence),
    ...(value.rejectedAlternatives === undefined ||
    value.rejectedAlternatives.length === 0
      ? []
      : [
          "",
          "Rejected alternatives",
          "",
          ...value.rejectedAlternatives.map(
            ({ alternative, reason }) => `- ${alternative}: ${reason}`,
          ),
        ]),
    ...(value.revisitTrigger === undefined
      ? []
      : ["", "Revisit trigger", "", value.revisitTrigger]),
    ...list("Raw trail", value.rawTrail),
    "",
  ].join("\n");
}
const TOMBSTONE = {
  text: "",
  tags: [],
  links: [],
  previous: [],
  deleted: true,
} as const;

function resolvedScope(config: MemoryConfig, services: Services): string {
  return (
    (services.levels.inProject ? config.scope : undefined) ??
    services.levels.defaultScope ??
    "general"
  );
}

function expiryChange(value: NoteValue) {
  const next = value.proposal?.validTo;
  return next !== undefined && (next ?? undefined) !== value.validTo
    ? next
    : undefined;
}
interface DecideItem {
  readonly id: string;
  readonly revision: number;
  readonly text?: string;
  readonly removedOwnerTags?: readonly string[];
  readonly changedScope?: string | null;
  readonly changedValidTo?: string | null;
}
interface DecideArgs {
  input: { items: DecideItem[]; approval?: Approval };
  config?: MemoryConfig;
  services: Services;
}
async function decide(
  { input, config = {}, services }: DecideArgs,
  decision: "accept" | "reject",
  check = false,
) {
  const approval = check
    ? undefined
    : approved(input.approval, `memory.${decision}`, "proposed notes");
  const outcome = check
    ? "nothing was written and no owner approval was used"
    : "nothing was written";
  const results: { id: string; status: string }[] = [];
  const planned: {
    id: string;
    source: Source;
    key: string;
    existing: StateRecord;
    old: NoteValue;
  }[] = [];
  // Every item is checked, but each note is reported and written once, under its resolved id
  // (device/note-1 and device/note-01 are the same note).
  const seen = new Set<string>();
  const report = (id: string, status: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    results.push({ id, status });
  };
  const written = new Set<string>();
  for (const item of input.items) {
    const requested = readRef(services.state, item.id);
    const found = await sourceFor(services, requested);
    if (unreached(found)) {
      report(requested, "not_found");
      continue;
    }
    const { source, number } = found;
    const id = idIn(source, number);
    if (source.readOnly) {
      report(id, "read_only");
      continue;
    }
    const key = noteKey(number);
    const existing = source.state.get(key);
    const old = existing && (existing.value as NoteValue);
    if (!existing || !old || old.deleted === true) {
      report(id, "not_found");
      continue;
    }
    if (
      old.status !== "proposed" &&
      old.proposal === undefined &&
      !(
        decision === "accept" &&
        old.status === undefined &&
        old.tags.includes("rule") &&
        confirmedRule(services.levels, source.level === "project", key, old) !==
          true
      )
    ) {
      report(id, "not_proposed");
      continue;
    }
    if (decision === "accept") {
      const problem = services.levels.memoryProblem?.({
        ...(old.proposal ?? old),
        approval,
        versionApproval: approval,
        previous: [],
        rejectedProposals: [],
      });
      if (problem) fail("INPUT_INVALID", problem);
    }
    const proposed = old.proposal?.text ?? old.text;
    if (
      existing.revision !== item.revision ||
      (item.text === undefined
        ? decision === "accept"
        : neutralize(item.text) !== neutralize(proposed))
    )
      fail(
        "PROPOSAL_CHANGED",
        `${id} is at revision ${existing.revision}, not the revision ${item.revision}${check ? "" : " the owner approved"}, or its proposed text differs; ${outcome}. Show it again, ask the owner about what it says now, and retry with that revision and text.`,
      );
    const dropped = removedOwnerTags(
      old.tags,
      old.proposal?.tags ?? old.tags,
      config,
    );
    if (
      decision === "accept" &&
      canonical(dropped) !==
        canonical([...(item.removedOwnerTags ?? [])].sort())
    )
      fail(
        "PROPOSAL_CHANGED",
        `${id} removes the owner tags [${dropped.join(", ")}]; ${outcome}. Retry with removedOwnerTags set to that list.`,
      );
    const expectedScope =
      decision === "accept" &&
      old.status === undefined &&
      old.proposal !== undefined &&
      old.proposal.scope !== old.scope
        ? (old.proposal.scope ?? null)
        : undefined;
    if (decision === "accept" && item.changedScope !== expectedScope)
      fail(
        "PROPOSAL_CHANGED",
        expectedScope === undefined
          ? `${id} does not change its scope; ${outcome}. Retry without changedScope.`
          : `${id} changes its scope to ${JSON.stringify(expectedScope)}; ${outcome}. Retry with changedScope set to ${JSON.stringify(expectedScope)}.`,
      );
    if (decision === "accept" && item.changedValidTo !== expiryChange(old))
      fail(
        "PROPOSAL_CHANGED",
        `${id} expiry differs; ${outcome}. Copy changedValidTo from memory.proposals.`,
      );
    if (written.has(id)) continue;
    written.add(id);
    planned.push({ id, source, key, existing, old });
  }
  if (check && results.length > 0)
    fail(
      "PROPOSAL_CHANGED",
      `${results.map(({ id, status }) => `${id} is ${status.replace("_", " ")}`).join("; ")}; ${outcome}. Only pending proposals can be accepted or rejected. Read these items again, ask the owner about what is pending now, and retry without the others.`,
    );
  if (approval === undefined) return { results: [] };
  if (decision === "accept") {
    for (const { id, old } of planned) {
      const next = old.proposal ?? old;
      if (old.tags.includes("rule") || next.tags.includes("rule"))
        await confirmRule(
          services,
          "Accept " + id + " with text, tags, scope and expiry:",
          next,
        );
    }
  }
  const at = approval.at;
  for (const { id, source, key, existing, old } of planned) {
    const { status: _status, proposal, ruleStamp: priorStamp, ...kept } = old;
    const base: NoteValue = {
      ...kept,
      ...(source.level === "device" && decision === "reject" && priorStamp
        ? { ruleStamp: priorStamp }
        : {}),
      textRevision: old.textRevision ?? existing.revision,
    };
    let value: NoteValue;
    if (decision === "reject")
      value =
        proposal === undefined
          ? { ...base, status: "rejected" }
          : {
              ...base,
              // A note that was never accepted stays unserved when its pending revision is rejected.
              ...(old.status === undefined ? {} : { status: old.status }),
              rejectedProposals: [
                ...(old.rejectedProposals ?? []),
                proposal,
              ].slice(-MAX_VERSIONS),
            };
    else if (proposal === undefined)
      value = { ...base, approval, versionApproval: approval };
    else {
      const stamps = shown(source.state, existing, old);
      const {
        importedSource: _source,
        textRevision: _revision,
        scope: _scope,
        validTo: _validTo,
        ...rest
      } = base;
      const nextValidTo =
        proposal.validTo === undefined
          ? old.validTo
          : (proposal.validTo ?? undefined);
      value = {
        ...rest,
        text: proposal.text,
        ...(proposal.text === old.text ? sourceFields(old) : {}),
        ...(proposal.scope === undefined ? {} : { scope: proposal.scope }),
        ...(nextValidTo === undefined ? {} : { validTo: nextValidTo }),
        ...(proposal.kind === undefined ? {} : { kind: proposal.kind }),
        ...(proposal.date === undefined ? {} : { date: proposal.date }),
        ...(proposal.rawTrail === undefined
          ? {}
          : { rawTrail: proposal.rawTrail }),
        tags: proposal.tags,
        links: proposal.links,
        changedAt: at,
        textAt: at,
        previous: versionsOf(existing, old)
          .map((version, i) => ({
            ...version,
            text: old.previous[i]?.text ?? old.text,
            at: stamps[i]!.at,
          }))
          .slice(-MAX_VERSIONS),
        approval,
        versionApproval: approval,
        // Moves keep text version numbers while the destination store starts at revision one.
        ...((old.textRevision ?? 0) > existing.revision
          ? { textRevision: old.textRevision! + 1 }
          : {}),
      };
    }
    if (decision === "accept") value = deviceRule(source, value);
    try {
      source.state.put(key, value, { expectRevision: existing.revision });
    } catch (error) {
      if (!conflict(error)) throw error;
      results.push({ id, status: "conflict" });
      continue;
    }
    if (decision === "accept") rememberRule(services, source, key, value);
    results.push({
      id,
      status: decision === "accept" ? "accepted" : "rejected",
    });
  }
  return { results };
}

async function listProjects({
  input = {},
  services: { levels },
}: {
  input?: { limit?: number; cursor?: string };
  services: Services;
}) {
  const all = await levels.projects();
  const key = ({ name, id }: { name: string; id: string }) => `${name}!${id}`;
  all.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  const start = all.findIndex((project) => key(project) > (input.cursor ?? ""));
  if (start < 0) return { projects: [] };
  const end = start + (input.limit ?? 8);
  const projects = [];
  for (let i = start; i < Math.min(end, all.length); i++) {
    const { id, name, current } = all[i]!;
    const duplicate = all[i - 1]?.name === name || all[i + 1]?.name === name;
    const peer = await levels.peer(id, true, true);
    projects.push({
      id,
      name,
      current,
      reachable: peer.status === "found",
      ...(duplicate && {
        hint: "Multiple projects share this name. Use the project id.",
      }),
    });
  }
  return { projects, ...(end < all.length && { next: key(all[end - 1]!) }) };
}

async function convert({
  services,
  input = {},
}: {
  services: Services;
  input?: {
    preview?: boolean;
    confirmRules?: boolean;
    leaveOut?: string[];
    level?: Level;
  };
}) {
  const source = await writeTarget(services, input.level ?? "device");
  const local = source.level === "project";
  const { state } = source;
  const { levels } = services;
  let fresh = 0,
    alreadyConverted = 0;
  const rules: string[] = [],
    flagged: string[] = [];
  const kept: Record<string, string> = {};
  const active: Note[] = [],
    blocked: Note[] = [],
    edits: Note[] = [];
  const liveRules = new Map<string, number>();
  const now = Date.now();
  for (const record of state.list("note/")) {
    const note = noteOf(source, record);
    const { value: v, id } = note;
    if (v.deleted) continue;
    const edit = v.proposal;
    const expired = isExpired(v, now);
    const liveEdit =
      edit &&
      !edit.withdrawn &&
      !isExpired(
        {
          validTo:
            edit.validTo === undefined
              ? v.validTo
              : (edit.validTo ?? undefined),
        },
        now,
      );
    if (expired && !liveEdit) continue;
    const rule = v.tags.includes("rule");
    const liveRule = !expired && rule && !v.status;
    if (liveRule) liveRules.set(record.key, record.revision);
    const unmarked =
      liveRule && confirmedRule(levels, local, record.key, v) !== true;
    if (local && liveRule && !unmarked) kept[record.key] = ruleStamp(v);
    if (!unmarked && !edit && v.status !== "proposed") continue;
    if (levels.memoryProblem?.(v) || (edit && levels.memoryProblem?.(edit))) {
      flagged.push(id);
      if (unmarked) blocked.push(note);
      continue;
    }
    if (unmarked) active.push(note);
    if (unmarked || rule || edit?.tags.includes("rule")) rules.push(id);
    else if (edit) {
      if (liveEdit) edits.push(note);
    } else if (v.from?.startsWith(`${source.prefix}/note-`)) alreadyConverted++;
    else fresh++;
  }
  const counts = {
    new: fresh,
    alreadyConverted,
    edits: edits.length,
    rules: rules.length,
    flagged: flagged.length,
  };
  const { confirmRules } = input;
  const leaveOut = (input.leaveOut ?? []).map((id) =>
    readRef(services.state, id),
  );
  for (const id of leaveOut)
    if (!confirmRules || !active.some((n) => n.id === id))
      fail("INPUT_INVALID", "Expected an unconfirmed active rule ID.");
  if (input.preview) return { counts };
  const result = { counts, rules, flagged };
  const marker = "meta/converted";
  const prior = state.get(marker);
  if (!confirmRules && !edits.length && (prior || !(fresh + rules.length)))
    return result;
  const revisionEntry = ({ record, value }: Note, fields: NoteValue) => ({
    key: record.key,
    expectRevision: record.revision,
    value: { ...fields, textRevision: value.textRevision ?? record.revision },
  });
  const entries: BatchEntry[] = [];
  let checkUnchanged: (() => void) | undefined;
  if (confirmRules) {
    const keep = ["Will keep loading"],
      skip = ["Rules that will stop loading"];
    for (const note of active) {
      const { id, value } = note;
      const list = leaveOut.includes(id) ? skip : keep;
      const scope = JSON.stringify(value.scope ?? "general");
      const text = JSON.stringify(value.text);
      const tags = JSON.stringify(value.tags);
      const expiry = JSON.stringify(value.validTo ?? "never");
      list.push(
        `${list.length}. ${id} ${scope} ${text} tags=${tags} expires=${expiry}`,
      );
      if (list === keep && local) kept[note.record.key] = ruleStamp(value);
      else if (list === keep)
        entries.push(
          revisionEntry(note, { ...value, ruleStamp: ruleStamp(value) }),
        );
    }
    for (const { id } of blocked)
      skip.push(`${skip.length}. ${id} (possible secret)`);
    const question = `Confirm these ${source.prefix} rules and permanently require typed approval.`;
    const ask = [...keep, ...skip, question].join("\n");
    if (!levels.seal || !(await levels.confirmRule?.(ask)))
      fail("HUMAN_REQUIRED", "Strict loading was not enabled.");
    checkUnchanged = () => {
      const after = state.list("note/").filter((record) => {
        const v = record.value as NoteValue;
        return (
          !v.deleted &&
          !v.status &&
          v.tags.includes("rule") &&
          !isExpired(v, Date.now())
        );
      });
      if (
        after.length !== liveRules.size ||
        after.some((record) => liveRules.get(record.key) !== record.revision)
      )
        fail("INPUT_CONFLICT", "Rules changed. Review the list again.");
    };
    checkUnchanged();
  }
  const snapshot = levels.snapshot?.(local);
  if (!snapshot) fail("HUMAN_REQUIRED", "Run forge memory convert locally.");
  if (confirmRules) {
    if (entries.length) state.putMany(entries);
    levels.seal!(local, kept, local ? checkUnchanged : undefined);
  } else
    for (const note of edits) {
      const { proposal, ...original } = note.value;
      const { at, validTo = original.validTo, ...fields } = proposal!;
      const counter = readCounter(state, NOTE_COUNTER);
      const last = counter.last + 1;
      const split: NoteValue = {
        ...fields,
        createdAt: at,
        ...(validTo ? { validTo } : {}),
        from: note.id,
        previous: [],
        status: "proposed",
      };
      state.putMany([
        {
          key: NOTE_COUNTER,
          value: { last },
          expectRevision: counter.revision,
        },
        { key: noteKey(last), value: split, expectRevision: 0 },
        revisionEntry(note, original),
      ]);
    }
  if (!confirmRules && !prior) state.put(marker, true, { expectRevision: 0 });
  return { ...result, snapshot };
}

module.exports = {
  "memory.convert": convert,
  "memory.projects": listProjects,
  "memory.scope": ({
    config = {},
    services,
  }: {
    config?: MemoryConfig;
    services: Services;
  }) => ({
    scope: resolvedScope(config, services),
  }),
  "memory.rules": async ({
    input = {},
    config = {},
    services,
  }: {
    input?: { notes?: boolean };
    config?: MemoryConfig;
    services: Services;
  }) => {
    const sources = [deviceSource(services.state)];
    const project = services.levels.inProject
      ? await ownProject(services)
      : undefined;
    if (project) sources.push(project);
    const scope = resolvedScope(config, services);
    const nowMs = services.now?.() ?? Date.now();
    const counts = new Map<string, number>([["general", 0]]);
    counts.set(scope, 0);
    let waiting = 0;
    let unstamped = 0,
      damaged = false;

    const rules: {
      scope: string;
      text: string;
      at: string;
      id: string;
      revision: number;
      updated: string;
      source: number;
      number: number;
      groupKey: string;
    }[] = [];
    for (const [sourceIndex, source] of sources.entries()) {
      const replacements: Replacements = new Map();
      let before: number | undefined;
      for (;;) {
        const records = notePage(source, {
          ...(before === undefined ? {} : { before }),
          limit: LIST_LIMIT,
          descending: true,
        });
        indexNotes(records, replacements);
        for (const note of records) {
          const value = note.value as Partial<NoteValue> | null;
          if (
            !value ||
            typeof value.text !== "string" ||
            value.deleted === true ||
            isExpired(value, nowMs) ||
            freshness(source, note, nowMs).age === "archived"
          )
            continue;
          // Proposed notes and revisions wait for the owner: they are counted, never served.
          if (value.proposal !== undefined || value.status === "proposed")
            waiting += 1;
          if (value.status !== undefined) continue;
          if (replacers(replacements, note, config).length) continue;
          const noteScope =
            value.scope ??
            (source.level === "project" ? scope : undefined) ??
            "general";
          const countScope =
            source.level === "project" && !counts.has(noteScope)
              ? scope
              : noteScope;
          const count = counts.get(countScope);
          if (count !== undefined) counts.set(countScope, count + 1);
          if (
            count === undefined ||
            !input.notes ||
            !value.tags?.includes("rule")
          )
            continue;
          const local = source.level === "project";
          const confirmed = confirmedRule(
            services.levels,
            local,
            note.record.key,
            note.value,
          );
          if (confirmed !== true) {
            unstamped++;
            const status = local
              ? confirmed
              : services.levels.legacy?.(
                  false,
                  note.record.key,
                  ruleStamp(note.value),
                );
            if (status === "damaged") damaged = true;
            if (status !== true && status !== "baseline") continue;
          }
          rules.push({
            scope: noteScope,
            text: value.text,
            at: dates(source.state, note.record, note.value).createdAt,
            id: note.id,
            revision: note.record.revision,
            updated: contentTime(source.state, note.record, note.value),
            groupKey: JSON.stringify([
              noteScope,
              value.text,
              trustOf(note.record, note.value),
              value.kind ?? "note",
              [...value.tags].sort(),
            ]),
            source: sourceIndex,
            number: note.number,
          });
        }
        const last = records.at(-1);
        if (records.length < LIST_LIMIT || !last) break;
        before = last.number;
      }
    }
    const text = [
      "Forge memory notes: " +
        [...counts]
          .map(([name, count]) => inline(name) + " " + count)
          .join(", ") +
        ".",
      "Before a task, search memory for its topic; prefer hits scoped " +
        (scope === "general" ? "general" : inline(scope) + " or general") +
        ".",
      `${services.commandsFor?.("memory.search")[0] ?? "forge memory search"} "<topic>"`,
      `${showCommand(services)} <id>`,
    ].join("\n");
    const lines: string[] = [];
    const selected: { id: string; revision: number; scope: string }[] = [];
    const omitted: {
      id: string;
      revision: number;
      scope: string;
      reason: "over-cap";
    }[] = [];
    let used = 0;
    let omittedCount = 0;
    rules.sort(
      (a, b) =>
        Number(b.scope === "general") - Number(a.scope === "general") ||
        a.at.localeCompare(b.at) ||
        a.source - b.source ||
        a.number - b.number,
    );
    const groups = new Map<string, { index: number; sources: string }>();
    for (const rule of rules) {
      const identity = {
        id: rule.id,
        revision: rule.revision,
        scope: rule.scope,
      };
      const note = inline(rule.text);
      const key = rule.groupKey;
      const group = groups.get(key);
      const datesLabel = `(created ${rule.at.slice(0, 10)}${rule.updated === rule.at ? "" : `, updated ${rule.updated.slice(0, 10)}`})`;
      const source = `${cite(rule.id, rule.scope)}@${rule.revision} ${datesLabel}`;
      const sources = group ? `${group.sources}, ${source}` : source;
      const label = group
        ? sources
        : `${cite(rule.id, rule.scope)} ${datesLabel}`;
      const line = `- [${inline(rule.scope).replaceAll("]", ")")}] ${label} ${note}`;
      const size = group
        ? line.length - lines[group.index]!.length
        : line.length + (lines.length ? 1 : 0);
      if (used + size > 6000) {
        omittedCount++;
        if (omitted.length < 50)
          omitted.push({ ...identity, reason: "over-cap" });
        continue;
      }
      used += size;
      const index = group?.index ?? lines.length;
      lines[index] = line;
      groups.set(key, { index, sources });
      selected.push(identity);
    }
    if (omittedCount)
      lines.push(`${omittedCount} more rule notes did not fit; search them.`);
    if (unstamped)
      lines.push(
        (damaged ? "Damaged memory-rules record. " : "") +
          unstamped +
          " rules await owner confirmation. Run forge memory convert --confirm-rules for device and --level project for project rules.",
      );
    const packet = fence([...lines, text].join("\n"), "memory:rules");
    let utf8Bytes = 0;
    let characters = 0;
    // The block VM has no encoder; string iteration yields code points, including lone surrogates
    // which UTF-8 encodes as the three-byte replacement character.
    for (const character of packet.text) {
      const point = character.codePointAt(0)!;
      utf8Bytes +=
        point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
      characters++;
    }
    return {
      text: packet,
      receipt: {
        selected,
        ...(waiting === 0
          ? {}
          : {
              proposed: {
                count: waiting,
                message:
                  waiting === 1
                    ? "1 proposed note awaits owner review"
                    : `${waiting} proposed notes await owner review`,
              },
            }),
        omitted,
        omittedCount,
        packet: { utf8Bytes, characters, characterUnit: "Unicode code points" },
        cap: {
          limit: 6000,
          used,
          unit: "UTF-16 code units",
          includes: "accepted rule lines and newline separators",
          excludes: "omission line and pointer",
        },
        warnings: Array.from(
          services.levels.warnings ?? [],
          ({ code, message }) => ({ code, message }),
        ),
      },
    };
  },

  "memory.attach": async ({
    input = {},
    config = {},
    services,
  }: {
    input?: {
      ids?: string[];
      labels?: string[];
      paths?: string[];
      seen?: { id: string; revision: number }[];
    };
    config?: MemoryConfig;
    services: Services;
  }) => {
    const measure = (text: string) => {
      let utf8Bytes = 0;
      let characters = 0;
      let jsonBytes = 0;
      for (const character of text) {
        const point = character.codePointAt(0)!;
        const bytes =
          point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
        utf8Bytes += bytes;
        // Count JSON's escaped payload without allocating and scanning an encoded copy.
        jsonBytes +=
          point === 0x22 || point === 0x5c
            ? 2
            : point < 0x20
              ? point === 8 ||
                point === 9 ||
                point === 10 ||
                point === 12 ||
                point === 13
                ? 2
                : 6
              : point >= 0xd800 && point <= 0xdfff
                ? 6
                : bytes;
        characters++;
      }
      return { utf8Bytes, characters, jsonBytes };
    };
    const ids = new Map(
      [...new Set(input.ids?.map((id) => readRef(services.state, id)))].map(
        (id, i) => [id, i],
      ),
    );
    const seen = new Set(
      (input.seen ?? []).map(
        (note) => `${readRef(services.state, note.id)}@${note.revision}`,
      ),
    );
    const sources = [deviceSource(services.state)];
    const project = services.levels.inProject
      ? await ownProject(services)
      : undefined;
    if (project) sources.push(project);
    const scope = resolvedScope(config, services);

    type Selection = {
      id: string;
      movedFrom?: string;
      revision: number;
      scope: string;
      reasons: string[];
    };
    const candidates: (Selection & {
      line: string;
      number: number;
      source: number;
      value: NoteValue;
    })[] = [];
    const replacements: Replacements = new Map();
    const byId = new Map<string, Selection>();
    const moved: (ReturnType<typeof movedPointer> & { id: string })[] = [];
    for (const [sourceIndex, source] of sources.entries()) {
      let after = 0;
      for (;;) {
        const records = notePage(source, {
          after,
          limit: LIST_LIMIT,
          descending: false,
        });
        indexNotes(records, replacements);
        for (const original of records) {
          const resolved =
            original.value?.deleted && ids.has(original.id)
              ? followMoved(services, source, original.record, project)
              : { source, ...original };
          if ("status" in resolved) {
            moved.push({ id: original.id, ...resolved });
            continue;
          }
          const note = resolved;
          const noteSource = resolved.source;
          const movedFrom =
            "movedFrom" in resolved && typeof resolved.movedFrom === "string"
              ? resolved.movedFrom
              : undefined;
          if (movedFrom !== undefined)
            ids.set(
              note.id,
              Math.min(ids.get(note.id) ?? Infinity, ids.get(movedFrom)!),
            );
          const value = note.value as Partial<NoteValue> | null;
          if (
            !value ||
            typeof value.text !== "string" ||
            value.deleted === true ||
            value.status !== undefined
          )
            continue;
          const noteScope =
            value.scope ?? (noteSource.level === "project" ? scope : "general");
          if (
            noteSource.level === "device" &&
            noteScope !== "general" &&
            noteScope !== scope
          )
            continue;
          if (!ids.has(note.id)) continue;
          const reasons = ["asked"];
          const existing = byId.get(note.id);
          if (existing) {
            if (movedFrom !== undefined) existing.movedFrom = movedFrom;
            continue;
          }
          const at = dates(noteSource.state, note.record, note.value).createdAt;
          const updated = contentTime(
            noteSource.state,
            note.record,
            note.value,
          );
          const text = value.text.replace(/[\s\u0085]+/gu, " ").trim();
          const line = `- [${noteScope}] ${cite(note.id, value.scope)} (created ${at.slice(0, 10)}${updated === at ? "" : `, updated ${updated.slice(0, 10)}`}) ${text}`;
          candidates.push({
            id: note.id,
            ...(movedFrom === undefined ? {} : { movedFrom }),
            revision: note.record.revision,
            scope: noteScope,
            reasons,
            value: note.value,
            line,
            number: note.number,
            source: noteSource.level === "project" ? 1 : sourceIndex,
          });
          byId.set(note.id, candidates.at(-1)!);
        }
        const last = records.at(-1);
        if (records.length < LIST_LIMIT || !last) break;
        after = last.number;
      }
    }
    moved.sort((a, b) => ids.get(a.id)! - ids.get(b.id)!);
    candidates.sort(
      (a, b) =>
        (ids.get(a.id) ?? Infinity) - (ids.get(b.id) ?? Infinity) ||
        Number(b.scope === "general") - Number(a.scope === "general") ||
        a.number - b.number ||
        a.source - b.source,
    );
    const selected: Selection[] = [];
    const omitted: (Omit<Selection, "reasons"> & {
      reason: "seen" | "over-budget" | "response-limit";
    })[] = [];
    let omittedCount = 0;
    const omit = (
      note: (typeof candidates)[number],
      reason: (typeof omitted)[number]["reason"],
    ) => {
      omittedCount++;
      if (omitted.length < 50)
        omitted.push({
          id: note.id,
          ...(note.movedFrom === undefined
            ? {}
            : { movedFrom: note.movedFrom }),
          revision: note.revision,
          scope: note.scope,
          reason,
        });
    };
    const warnings = Array.from(
      services.levels.warnings ?? [],
      ({ code, message }) => ({ code, message }),
    );
    const lines: string[] = [];
    let used = 0;
    let responseUsed = 0;
    let responseOmissions = 0;
    let oversized: string | undefined;
    // 128 KiB of JSON-encoded lines and selections leaves room for 50 omissions and warnings.
    // Even an 8000-character add note made entirely of JSON escapes fits on its own.
    const responseLimit = 131072;
    for (const note of candidates) {
      if (replacers(replacements, note, config).length) continue;
      const identity = {
        id: note.id,
        ...(note.movedFrom === undefined ? {} : { movedFrom: note.movedFrom }),
        revision: note.revision,
        scope: note.scope,
      };
      if (seen.has(`${note.id}@${note.revision}`)) {
        omit(note, "seen");
        continue;
      }
      const line = fence(note.line, "memory:attach").text;
      const lineSize = measure(line);
      const size = lineSize.utf8Bytes + (lines.length ? 1 : 0);
      if (used + size > 4096 && !ids.has(note.id)) {
        omit(note, "over-budget");
        continue;
      }
      const overBudget =
        used + size > 4096 && ids.has(note.id)
          ? {
              code: "ATTACH_OVER_BUDGET",
              message: `Asked note ${note.id} exceeds the 4096 UTF-8 byte budget (${used + size} bytes used).`,
            }
          : undefined;
      const responseSize =
        lineSize.jsonBytes +
        measure(
          JSON.stringify([
            "",
            { ...identity, reasons: note.reasons },
            overBudget,
          ]),
        ).utf8Bytes;
      if (responseUsed + responseSize > responseLimit) {
        omit(note, "response-limit");
        if (ids.has(note.id)) responseOmissions++;
        if (responseSize > responseLimit) oversized ??= note.id;
        continue;
      }
      if (overBudget) warnings.push(overBudget);
      used += size;
      responseUsed += responseSize;
      lines.push(line);
      selected.push({ ...identity, reasons: note.reasons });
    }
    if (responseOmissions)
      warnings.push({
        code: "ATTACH_RESPONSE_LIMIT",
        message: `${responseOmissions} asked note${responseOmissions === 1 ? "" : "s"} exceeded the response limit; request them again in another call.${oversized ? ` Read an individually oversized note in full with ${showCommand(services)} ${oversized}.` : ""}`,
      });
    const packet = fence(lines.join("\n"), "memory:attach");
    const packetSize = measure(packet.text);
    return {
      text: packet,
      receipt: {
        selected,
        ...(moved.length ? { moved } : {}),
        omitted,
        omittedCount,
        packet: {
          utf8Bytes: packetSize.utf8Bytes,
          characters: packetSize.characters,
          characterUnit: "Unicode code points",
        },
        cap: {
          limit: 4096,
          used,
          unit: "UTF-8 bytes",
          includes: "accepted note lines and newline separators",
          excludes: "receipt",
        },
        warnings,
      },
    };
  },

  "memory.add": async ({
    input,
    config = {},
    services,
  }: {
    input: NoteFields & {
      id?: string;
      level?: Level;
      expectRevision?: number;
      approval?: Approval;
      replaces?: readonly string[];
      verify?: boolean;
      subject?: string;
      predicate?: string;
      coexistsWith?: readonly string[];
      reason?: string;
    };
    config?: MemoryConfig;
    services: Services;
  }) => {
    const resolve = (id: string) => readRef(services.state, id);
    const resolvedInput = () => ({
      ...input,
      ...(input.id && { id: resolve(input.id) }),
      ...(input.links && { links: input.links.map(resolve) }),
      ...(input.replaces && { replaces: input.replaces.map(resolve) }),
      ...(input.coexistsWith && {
        coexistsWith: input.coexistsWith.map(resolve),
      }),
    });
    if (input.id !== undefined) input = resolvedInput();
    if (input.date !== undefined && !validDay(input.date))
      fail(
        "INPUT_INVALID",
        "date must be a real calendar date in YYYY-MM-DD form",
      );
    if (typeof input.validTo === "string" && !validUtcIso(input.validTo))
      fail("INPUT_INVALID", VALID_TO_ERROR);
    if (
      input.verify &&
      (!input.id ||
        !input.expectRevision ||
        Object.keys(input).some(
          (key) => !["id", "expectRevision", "verify"].includes(key),
        ))
    )
      fail("INPUT_INVALID", "Verify with only id and expectRevision.");
    if (input.id === undefined && input.text === undefined)
      fail("INPUT_INVALID", "text is required when adding a new note");
    if (
      input.id !== undefined &&
      !input.verify &&
      input.text === undefined &&
      input.validTo === undefined
    )
      fail("INPUT_INVALID", "text or validTo is required when editing a note");
    const { subject, predicate } = input;
    const keyed = subject !== undefined || predicate !== undefined;
    if (keyed) {
      if (input.id !== undefined || input.tags?.includes("rule"))
        fail(
          "INPUT_INVALID",
          "Only a new ordinary note can have a subject and predicate.",
        );
      const owned = [
        ...new Set(
          (input.tags ?? []).filter(
            (tag) => ownerTag([tag], config) !== undefined,
          ),
        ),
      ];
      if (owned.length)
        fail(
          "INPUT_INVALID",
          `Keyed facts cannot carry owner tag${owned.length === 1 ? "" : "s"} ${owned.join(", ")}; save it without subject and predicate or without the tag${owned.length === 1 ? "" : "s"}.`,
        );
      for (const name of [subject, predicate])
        if (
          typeof name !== "string" ||
          !name.trim() ||
          [...name].length > 120 ||
          /[\p{Cc}\p{Zl}\p{Zp}]/u.test(name)
        )
          fail(
            "INPUT_INVALID",
            "Supply both subject and predicate as single-line names of at most 120 characters without control characters.",
          );
    }
    if (input.id !== undefined && input.replaces !== undefined)
      fail("INPUT_INVALID", "Only a new note can replace other notes");
    if (input.id !== undefined && retrying(services.state).keyed)
      fail(
        "INPUT_INVALID",
        "Only a new note can take intent_id; send expectRevision to repeat an edit safely",
      );
    if (
      input.id !== undefined &&
      (input.coexistsWith !== undefined || input.reason !== undefined)
    )
      fail(
        "INPUT_INVALID",
        "Only a new note can supply coexistsWith or a conflict reason",
      );
    // An edit is a partial update: a field left out keeps its stored value, and clearing is said
    // outright (null for the scope, an empty list for tags or links). A new note has nothing to keep.
    const at = new Date().toISOString();
    const evidence =
      services.levels.caller === "agent" && input.tags?.includes("rule");
    const evidenceNotice = evidence
      ? {
          notice:
            "Saved as ordinary evidence without the rule tag because only the owner can confirm a rule at a terminal.",
        }
      : {};
    const fields = (
      previous: readonly Version[],
      kept?: NoteValue,
      newScope?: string,
    ): NoteValue => {
      const scope =
        input.scope === undefined
          ? kept === undefined
            ? newScope
            : kept.scope
          : (input.scope ?? undefined);
      const validTo =
        input.validTo === undefined
          ? kept?.validTo
          : (input.validTo ?? undefined);
      const text = input.text ?? kept?.text ?? "";
      const metadataOnly = kept !== undefined && input.text === undefined;
      const tags =
        evidence && !kept?.tags.includes("rule")
          ? input.tags!.filter((tag) => tag !== "rule")
          : (input.tags ?? kept?.tags ?? []);
      const kind = input.kind ?? kept?.kind;
      const date = input.date ?? kept?.date;
      const rawTrail = input.rawTrail ?? kept?.rawTrail;
      const changed =
        !kept ||
        text !== kept.text ||
        scope !== kept.scope ||
        validTo !== kept.validTo ||
        kind !== kept.kind ||
        date !== kept.date ||
        canonical(rawTrail ?? []) !== canonical(kept.rawTrail ?? []) ||
        canonical(tags) !== canonical(kept.tags);
      return {
        text,
        createdAt: kept?.createdAt ?? at,
        ...(kept?.createdAtApprox ? { createdAtApprox: true as const } : {}),
        changedAt: changed ? at : (kept?.changedAt ?? kept?.createdAt ?? at),
        ...(metadataOnly
          ? {
              ...(kept.textAt === undefined ? {} : { textAt: kept.textAt }),
              ...(kept.textRevision === undefined
                ? {}
                : { textRevision: kept.textRevision }),
              ...(kept.versionApproval === undefined
                ? {}
                : { versionApproval: kept.versionApproval }),
            }
          : { textAt: at }),
        ...(scope === undefined ? {} : { scope }),
        ...(validTo === undefined ? {} : { validTo }),
        ...(kind === undefined ? {} : { kind }),
        ...(date === undefined ? {} : { date }),
        ...(rawTrail === undefined ? {} : { rawTrail }),
        tags,
        links: qualifiedLinks(input.links ?? kept?.links ?? []),
        ...(kept?.replaces ? { replaces: kept.replaces } : {}),
        ...(kept?.restoredReplaces
          ? { restoredReplaces: kept.restoredReplaces }
          : {}),
        ...(kept && text === kept.text ? sourceFields(kept) : {}),
        ...(kept?.restored ? { restored: kept.restored } : {}),
        previous,
        ...(kept?.approval === undefined ? {} : { approval: kept.approval }),
        ...(kept?.from === undefined ? {} : { from: kept.from }),
        ...(kept?.proposedForget === true
          ? { proposedForget: true as const }
          : {}),
        ...(kept === undefined ? {} : pending(kept)),
      };
    };
    const editing = input.id === undefined ? undefined : qualified(input.id);
    if (editing !== undefined) {
      // The id says where the note lives; another project's notes are never changed from here.
      const found = await sourceFor(services, editing);
      if (unreached(found))
        return { status: "not_found" as const, id: editing };
      const { source, number } = found;
      if (source.readOnly) return { status: "read_only" as const, id: editing };
      const key = noteKey(number);
      const existing = source.state.get(key);
      const old = existing && (existing.value as NoteValue);
      if (!existing || !old || old.deleted === true)
        return { status: "not_found" as const, id: editing };
      if (input.verify && input.expectRevision !== undefined) {
        if (existing.revision !== input.expectRevision)
          fail(
            "REVISION_CONFLICT",
            "Read the current revision before verifying it.",
          );
        const device = source.device && services.levels.deviceVerification;
        const marks = device ? services.state : source.state;
        const mark = numberKey(
          device ? `verified/${source.prefix}/` : "verified/",
          number,
        );
        marks.putMany(
          [
            {
              key: mark,
              value: {
                revision: existing.revision,
                last_verified_at: services.now?.() ?? Date.now(),
              },
              expectRevision: marks.get(mark)?.revision ?? 0,
            },
          ],
          device
            ? {}
            : { readSet: [{ key, expectRevision: input.expectRevision }] },
        );
        return { status: "verified" as const, id: editing };
      }
      const checkEdit = (next: NoteValue | Proposal) => {
        const problem = services.levels.memoryProblem?.({
          ...next,
          approval: input.approval,
          versionApproval: undefined,
          previous: [],
          rejectedProposals: [],
        });
        if (problem) fail("INPUT_INVALID", problem);
      };
      const newTags = fields([], old).tags;
      const dropped =
        old.tags.includes("rule") ||
        newTags.includes("rule") ||
        old.status !== undefined
          ? removedOwnerTags(old.tags, newTags, config)
          : [];
      const removed = dropped[0];
      if (
        input.approval !== undefined &&
        removed === undefined &&
        old.status !== undefined
      )
        fail(
          "INPUT_INVALID",
          "Edit without approval, then use memory accept to approve the proposed note.",
        );
      const approval =
        removed === undefined || old.status === undefined
          ? old.approval
          : approved(input.approval, "memory.add", removed);
      const scope =
        input.scope === undefined ? old.scope : (input.scope ?? undefined);
      const nextText = input.text ?? old.text;
      const nextValidTo =
        input.validTo === undefined
          ? old.validTo
          : (input.validTo ?? undefined);
      const proposalValidTo =
        input.validTo === undefined ? old.validTo : input.validTo;
      if (
        old.status === undefined &&
        (old.tags.includes("rule") || newTags.includes("rule"))
      ) {
        const twins =
          ownerTag(newTags, config) === undefined
            ? undefined
            : twinsOf(source, nextText, scope, config, Date.parse(at), number);
        if (twins?.exact)
          return {
            status: "exists" as const,
            id: twins.exact.id,
            notice: twinNotice(twins.exact),
          };
        const hint = similarity(twins?.similar ?? []);
        const waiting: NoteValue = {
          ...old,
          textRevision: old.textRevision ?? existing.revision,
          proposal: {
            text: nextText,
            ...(scope === undefined ? {} : { scope }),
            ...(proposalValidTo === undefined
              ? {}
              : { validTo: proposalValidTo }),
            ...((input.kind ?? old.kind) === undefined
              ? {}
              : { kind: input.kind ?? old.kind }),
            ...((input.date ?? old.date) === undefined
              ? {}
              : { date: input.date ?? old.date }),
            ...((input.rawTrail ?? old.rawTrail) === undefined
              ? {}
              : { rawTrail: input.rawTrail ?? old.rawTrail }),
            tags: newTags,
            links: qualifiedLinks(input.links ?? old.links),
            at,
          },
        };
        checkEdit(waiting.proposal!);
        const record = source.state.put(key, waiting, {
          expectRevision: input.expectRevision ?? existing.revision,
        });
        const extra = [
          ...(removed === undefined
            ? []
            : [`removedOwnerTags [${dropped.join(", ")}]`]),
          ...(nextValidTo !== old.validTo
            ? [`changedValidTo ${JSON.stringify(nextValidTo ?? null)}`]
            : []),
          ...(scope !== old.scope
            ? [`changedScope ${JSON.stringify(scope ?? null)}`]
            : []),
        ];
        return {
          status: "updated" as const,
          id: editing,
          ...(services.levels.memoryProblem?.(waiting)
            ? {}
            : { note: present(source, editing, record, waiting, old.text) }),
          notice: `${removed === undefined ? "This change" : `This change removes the owner tag ${dropped.join(", ")}. It`} waits for the owner. The accepted text, scope and tags stay served until the owner accepts it with memory.accept: copy id, revision and the proposed text from memory.show ${cite(editing, old.scope)} into items${extra.length === 0 ? "" : `, and add ${extra.join(" and ")} to the item`}, then ${old.tags.includes("rule") || newTags.includes("rule") ? "run forge memory accept --input at a terminal and type the code" : "ask the owner and follow the approval request it returns"}.${hint.notice === undefined ? "" : ` ${hint.notice}`}`,
          ...(hint.similarTo === undefined
            ? {}
            : { similarTo: hint.similarTo }),
        };
      }
      if (old.proposal !== undefined) checkEdit(old.proposal);
      const stamps = shown(source.state, existing, old);
      const value = fields(
        input.text === undefined
          ? old.previous
          : versionsOf(existing, old)
              .map((version, i) => ({
                ...version,
                text: old.previous[i]?.text ?? old.text,
                at: stamps[i]!.at,
              }))
              .slice(-MAX_VERSIONS),
        {
          ...withoutProposal(old),
          ...dates(source.state, existing, old),
          changedAt: contentTime(source.state, existing, old),
          ...(input.text === undefined
            ? {
                textRevision: old.textRevision ?? existing.revision,
                textAt: old.textAt ?? stamps.at(-1)!.at,
              }
            : {}),
        },
      );
      if (approval !== undefined) Object.assign(value, { approval });
      if (removed !== undefined)
        Object.assign(value, { versionApproval: approval });
      // An edit to a rejected owner-tagged note puts the corrected note back in front of the owner.
      const resubmitted =
        (old.status === "rejected" || old.status === "withdrawn") &&
        ownerTag(value.tags, config) !== undefined;
      if (resubmitted) Object.assign(value, { status: "proposed" });
      checkEdit(value);
      // A pending note whose text or scope changes, or a note put back in front of the owner, never
      // becomes a second proposal of exactly what another owner note already says.
      const twins =
        (old.status === "proposed" || resubmitted) &&
        ownerTag(value.tags, config) !== undefined &&
        (resubmitted || nextText !== old.text || value.scope !== old.scope)
          ? twinsOf(
              source,
              nextText,
              value.scope,
              config,
              Date.parse(at),
              number,
            )
          : undefined;
      if (twins?.exact)
        return {
          status: "exists" as const,
          id: twins.exact.id,
          notice: twinNotice(twins.exact),
        };
      const hint = similarity(twins?.similar ?? []);
      // Moves keep text version numbers while the destination store starts at revision one.
      if (
        input.text !== undefined &&
        (old.textRevision ?? 0) > existing.revision
      )
        Object.assign(value, { textRevision: old.textRevision! + 1 });
      const related =
        old.status === undefined && nextText !== old.text
          ? checkNewNote(source, value, config, Date.parse(at), number)
          : undefined;
      const expected = canonical(value);
      const record = source.state.put(key, value, {
        expectRevision: input.expectRevision ?? existing.revision,
      });
      const read = source.state.get(key);
      if (
        canonical(read) !== canonical(record) ||
        canonical(read?.value) !== expected
      )
        fail(
          "INTERNAL",
          "memory.add write did not match its readback; reconcile with memory.show before retrying",
        );
      return {
        status: "updated" as const,
        id: editing,
        ...related?.hints,
        ...(old.status === undefined ? evidenceNotice : {}),
        ...(services.levels.memoryProblem?.(value)
          ? {}
          : {
              note: present(
                source,
                editing,
                record,
                record.value as NoteValue,
                nextText,
              ),
            }),
        ...(resubmitted || hint.notice !== undefined
          ? {
              notice: [
                resubmitted
                  ? `${editing} was ${old.status} and is proposed again with this text. It waits for the owner; memory.accept needs id, revision and text from memory.show ${editing}.`
                  : undefined,
                hint.notice,
              ]
                .filter((part) => part !== undefined)
                .join(" "),
            }
          : {}),
        ...(hint.similarTo === undefined ? {} : { similarTo: hint.similarTo }),
      };
    }
    const level = chooseLevel(input.level, config, services);
    if (level === "project" && input.replaces?.length) {
      requireProject(services);
      if (input.replaces.length > 8)
        fail("INPUT_INVALID", "A note can replace at most eight notes");
      if (!(await ownProject(services, { existing: true })))
        fail(
          "INPUT_INVALID",
          `Expected an earlier note in this store: ${input.replaces[0]}`,
        );
    }
    const target = await writeTarget(services, level);
    // The number and the note it numbers commit together.
    return committed(() => {
      const prior = retrying(target.state).prior?.(NOTE_PREFIX);
      if (prior)
        return { ...addedNote(target, prior, config), ...evidenceNotice };
      input = resolvedInput();
      const counter = readCounter(target.state, NOTE_COUNTER);
      const number = counter.last + 1;
      const value = fields(
        [],
        undefined,
        target.level === "device" && input.scope === undefined
          ? resolvedScope(config, services)
          : undefined,
      );
      const problem = services.levels.memoryProblem?.({
        ...value,
        subject,
        predicate,
      });
      if (problem) fail("INPUT_INVALID", problem);
      let matches: ReturnType<typeof checkNewNote>;
      try {
        matches = checkNewNote(target, value, config, Date.parse(at));
      } catch (error) {
        const concurrent = retrying(target.state).prior?.(NOTE_PREFIX);
        if (concurrent)
          return {
            ...addedNote(target, concurrent, config),
            ...evidenceNotice,
          };
        throw error;
      }
      const { readSet, exact, replacements, hints } = matches;
      const factKey = keyed
        ? "fact/" +
          services.crypto.sha256(
            JSON.stringify([value.scope, subject, predicate]),
          )
        : undefined;
      const row = factKey ? target.state.get(factKey) : undefined;
      const current = row?.value as Fact | undefined;
      let previous: string | undefined;
      if (current) {
        const record = target.state.get(noteKey(current.number));
        const old = record?.value as NoteValue | undefined;
        if (
          record &&
          old &&
          !old.deleted &&
          record.revision === current.revision &&
          old.scope === value.scope
        ) {
          if (old.tags?.includes("rule"))
            fail("INPUT_INVALID", "A fact cannot replace a rule.");
          previous = idIn(target, current.number);
          const currentNote = noteOf(target, record);
          if (
            old.text === value.text &&
            isShownInScope(
              currentNote,
              replacements,
              config,
              Date.parse(at),
              old.validTo,
            )
          )
            return { status: "exists" as const, id: previous };
          if (current.number >= number)
            fail("REVISION_CONFLICT", "The fact changed during this save.");
          const protectedTag = ownerTag(old.tags, config);
          if (protectedTag)
            fail(
              "INPUT_INVALID",
              `Cannot replace owner-tagged note ${previous} (${protectedTag}); edit ${previous} with id and expectRevision to update it (which drops its fact key), forget it with owner approval first, or save this note without subject and predicate.`,
            );
          readSet.push({ key: record.key, expectRevision: current.revision });
        }
      }
      if (exact && !keyed) {
        const replay = retrying(target.state).prior?.(NOTE_PREFIX);
        return replay
          ? { ...addedNote(target, replay, config), ...evidenceNotice }
          : { status: "exists" as const, id: exact };
      }
      const targets = new Map<number, number>();
      const requested = [...(input.replaces ?? [])];
      if (previous && !requested.includes(previous)) requested.push(previous);
      if (requested.length > 8)
        fail("INPUT_INVALID", "A note can replace at most eight notes");
      for (const id of requested) {
        const n = noteNumberIn(target, id);
        if (!n || n >= number)
          fail(
            "INPUT_INVALID",
            `Expected an earlier note in this store: ${id}`,
          );
        if (targets.has(n)) fail("INPUT_INVALID", `Duplicate target ${id}`);
        const record = target.state.get(noteKey(n));
        const old = record?.value as NoteValue | undefined;
        if (!record || !old || old.deleted)
          fail("INPUT_INVALID", `Replacement target ${id} was not found`);
        if (!replacementScope(value, old))
          fail("INPUT_INVALID", `Replacement target ${id} is in another scope`);
        if (ownerTag(old.tags, config))
          fail("INPUT_INVALID", `Cannot replace owner-tagged note ${id}`);
        targets.set(n, record.revision);
      }
      const replaces = [...targets.keys()].map((n) => idIn(target, n));
      if (replaces.length) Object.assign(value, { replaces });
      const stored: NoteValue = value.tags.includes("rule")
        ? { ...value, status: "proposed" }
        : value;
      const expected = canonical(stored);
      const entries: BatchEntry[] = [
        {
          key: NOTE_COUNTER,
          value: { last: number },
          expectRevision: counter.revision,
        },
        {
          key: noteKey(number),
          value: stored,
          expectRevision: 0,
        },
      ];
      if (factKey && subject && predicate)
        entries.push(
          {
            key: factKey,
            value: { subject, predicate, number, revision: 1 } satisfies Fact,
            expectRevision: row?.revision ?? 0,
          },
          {
            key: numberKey("fact-index/", number),
            value: factKey,
            expectRevision: 0,
          },
        );
      for (const [n, expectRevision] of targets) {
        const key = numberKey(numberKey(REPLACED_BY, n) + "/", number);
        entries.push({ key, value: number, expectRevision: 0 });
        readSet.push({ key: noteKey(n), expectRevision });
      }
      const [, record] = retrying(target.state).putMany(entries, {
        readSet,
        receiptKey: noteKey(number),
      });
      const read = target.state.get(noteKey(number));
      if (
        !record ||
        canonical(read) !== canonical(record) ||
        canonical(read?.value) !== expected
      )
        fail(
          "INTERNAL",
          "memory.add write did not match its readback; reconcile with memory.show before retrying",
        );
      return {
        ...addedNote(target, record, config),
        ...hints,
        ...evidenceNotice,
      };
    });
  },

  "memory.search": async function search(
    {
      input,
      config = {},
      services,
    }: {
      input: {
        source?: "all";
        query: string;
        level?: Level;
        projects?: readonly string[];
        scope?: string;
        tag?: string;
        trust?: Trust;
        includeArchived?: boolean;
        includeExpired?: boolean;
        limit?: number;
        cursor?: string;
      };
      config?: MemoryConfig;
      services: Services;
    },
    attempt = 0,
  ): Promise<unknown> {
    if (input.source !== undefined)
      fail("UNAVAILABLE", "Connect this project before using source=all.");
    // Inside a project a search covers that project and the device. Another project is searched
    // only when the caller names it, and its notes come back read-only.
    if (input.level === "device" && (input.projects?.length ?? 0) > 0)
      fail(
        "INPUT_INVALID",
        'level "device" cannot be combined with projects; omit level to search device and named projects, or omit projects for a device-only search',
      );
    let sources: Source[] = [];
    const unreachable: Unreached[] = [];
    if (input.level !== "project") sources.push(deviceSource(services.state));
    const wantsOwn = input.level !== "device" && services.levels.inProject;
    const own = wantsOwn ? await ownProject(services) : undefined;
    if (own) sources.push(own);
    for (const ref of input.projects ?? []) {
      const other = await pulled(services, ref);
      if (!isSource(other)) unreachable.push(other);
      else if (!sources.some((source) => source.prefix === other.prefix))
        sources.push(other);
    }
    const rawTerms = [...new Set(terms(input.query))];
    const wanted = [...new Set(rawTerms.map(stem))];
    // Each source keeps its own bound: a page looks at the newest notes of each source below its
    // bound, and the sources share one window of SEARCH_WINDOW records. The cursor continues inside
    // the window (skip) and then on to each source's next older window, so every note can be
    // reached; a source with nothing older is marked x.
    const digestOf = (
      covered: readonly Source[],
      ownEmpty: boolean,
      useIndex: boolean,
    ) =>
      services.crypto
        .sha256(
          JSON.stringify([
            input.level ?? null,
            useIndex ? { rawTerms } : wanted,
            input.scope ?? null,
            input.tag ?? null,
            input.trust ?? null,
            ...(own?.device?.count(`verified/${own.prefix}/`) &&
            input.level === "project"
              ? [own.device.namespaceRevision?.()]
              : []),
            ...covered.map(({ prefix, state }) =>
              state.namespaceRevision === undefined
                ? prefix
                : [prefix, state.namespaceRevision()],
            ),
            ...(ownEmpty
              ? [{ emptyProject: services.levels.projectKey ?? null }]
              : []),
            ...(input.includeArchived ? [{ includeArchived: true }] : []),
            ...(input.includeExpired === true
              ? [{ includeExpired: true }]
              : []),
          ]),
        )
        .slice(0, 16);
    let ownEmpty = wantsOwn && !own;
    const indexed = input.cursor?.endsWith("i") === true;
    let cursorDigest = digestOf(sources, ownEmpty, indexed);
    const cursorMismatch =
      "This cursor belongs to a different search; repeat that search's query, level, projects, scope, tag and trust, or search again without a cursor";
    const parts = input.cursor === undefined ? [] : input.cursor.split(":");
    if (own && input.cursor !== undefined && parts[0] !== cursorDigest) {
      const withoutOwn = sources.filter((source) => source !== own);
      const emptyAtStart = digestOf(withoutOwn, true, indexed);
      if (parts[0] === emptyAtStart) {
        sources = withoutOwn;
        ownEmpty = true;
        cursorDigest = emptyAtStart;
      }
    }
    if (
      input.cursor !== undefined &&
      (parts.length !== 3 || parts[0] !== cursorDigest)
    )
      fail("INPUT_INVALID", cursorMismatch);
    const boundText = parts[1] ?? "";
    const [skipText, deadline] = (parts[2] ?? "0")
      .replace(/i$/u, "")
      .split("~");
    let expires = deadline === undefined ? Infinity : Number(deadline);
    if ((services.now?.() ?? Date.now()) >= expires)
      fail(
        "INPUT_INVALID",
        "A note expired. Restart the search without a cursor.",
      );
    const bounds =
      input.cursor === undefined
        ? sources.map(() => 0)
        : boundText
            .split(".")
            .map((bound) => (bound === "x" ? -1 : Number(bound)));
    if (bounds.length !== sources.length) fail("INPUT_INVALID", cursorMismatch);
    const skip = Number(skipText);
    const window = Math.max(
      1,
      Math.floor(SEARCH_WINDOW / Math.max(1, sources.length)),
    );
    const indexDigest = indexed
      ? cursorDigest
      : digestOf(sources, ownEmpty, true);
    const batch = Math.floor(skip / SEARCH_WINDOW);
    const fts =
      (input.cursor === undefined || indexed) &&
      services.searchIndex !== undefined &&
      rawTerms.length > 0 &&
      sources.some((source) => source.state.namespaceRevision?.() !== 0)
        ? await ftsQuerySources(
            services.searchIndex,
            sources,
            bounds,
            rawTerms,
            window,
            batch * window,
          )
        : undefined;
    if (fts) cursorDigest = indexDigest;
    if (indexed && !fts) fail("INPUT_INVALID", cursorMismatch);
    const pages = sources.map((source, index) => {
      const bound = bounds[index]!;
      const records = fts
        ? fts.records[index]!
        : bound === -1
          ? []
          : notePage(source, {
              ...(bound === 0 ? {} : { before: bound }),
              limit: window,
              descending: true,
            });
      return {
        source,
        index,
        bound,
        records,
        older: !fts && records.length === window,
      };
    });
    const wantedSet = new Set(wanted);
    const nowMs = services.now?.() ?? Date.now();
    const ages = new Map<StateRecord, "stale" | "archived">();
    const pendingNotices = new Set<Note>();
    const candidates: {
      note: Note;
      source: Source;
      order: number;
      served?: ReturnType<typeof searchText>;
    }[] = [];
    for (const page of pages) {
      for (const original of page.records) {
        if (original.value.deleted === true) continue;
        const { age, next } = freshness(page.source, original, nowMs);
        if (age === "archived" && !input.includeArchived) continue;
        if (age) ages.set(original.record, age);
        if (next !== undefined && Number.isFinite(next))
          expires = Math.min(expires, next);
        const { proposal: revision, ...accepted } = original.value;
        const proposal =
          revision !== undefined &&
          revision.validTo === undefined &&
          accepted.validTo !== undefined
            ? { ...revision, validTo: accepted.validTo }
            : revision;
        const eligible = (version: NoteValue | Proposal) =>
          (input.scope === undefined || version.scope === input.scope) &&
          (input.tag === undefined || version.tags.includes(input.tag)) &&
          (input.includeExpired === true ||
            typeof version.validTo !== "string" ||
            Date.parse(version.validTo) > nowMs);
        if (input.includeExpired !== true)
          for (const end of [accepted.validTo, proposal?.validTo]) {
            if (end && Date.parse(end) > nowMs)
              expires = Math.min(expires, Date.parse(end));
          }
        const hit = fts?.matches.get(original.id);
        const live =
          eligible(accepted) &&
          hit?.current !== false &&
          (input.trust === undefined ||
            input.trust === trustOf(original.record, accepted));
        const pending =
          proposal !== undefined &&
          eligible(proposal) &&
          hit?.pending !== false &&
          (input.trust === undefined || input.trust === "unreviewed");
        if (!live && !pending) continue;
        let note = original;
        let served: ReturnType<typeof searchText> | undefined;
        if (live && proposal !== undefined) {
          if (hit && eligible(proposal))
            served = searchText(original, wanted, "accepted");
          else if (!pending || hit) {
            note = { ...original, value: accepted };
            pendingNotices.add(note);
          }
        }
        if (!live && proposal) {
          served = searchText(original, wanted, "pending");
          const { scope: _scope, validTo: _expiry, ...base } = accepted;
          note = {
            ...original,
            value: {
              ...base,
              text: proposal.text,
              tags: proposal.tags,
              status: "proposed",
              ...(proposal.scope === undefined
                ? {}
                : { scope: proposal.scope }),
              ...(proposal.validTo ? { validTo: proposal.validTo } : {}),
            },
          };
        }
        if (input.trust !== undefined) {
          served ??= searchText(note, wanted);
          if (served.trust !== input.trust) continue;
          candidates.push({
            note,
            source: page.source,
            order: page.index,
            served,
          });
          continue;
        }
        candidates.push({
          note,
          source: page.source,
          order: page.index,
          ...(served ? { served } : {}),
        });
      }
    }
    const countsFor = ({ text, tags, proposal }: NoteValue) =>
      countTerms(
        `${text} ${tags.join(" ")} ${proposal?.text ?? ""} ${proposal?.tags.join(" ") ?? ""}`,
        wantedSet,
      );
    const documents =
      (fts && input.scope === undefined) || wanted.length === 0
        ? []
        : candidates.map((candidate) => ({
            ...candidate,
            ...countsFor(candidate.note.value),
          }));
    const createdTimes = new Map<Note, number>();
    const createdTime = (document: { note: Note; source: Source }) => {
      const { note, source } = document;
      let time = createdTimes.get(note);
      if (time === undefined) {
        time = Date.parse(
          dates(source.state, note.record, note.value).createdAt,
        );
        createdTimes.set(note, time);
      }
      return time;
    };
    const scopedScores =
      fts && input.scope !== undefined
        ? new Map(
            scoreDocuments(documents, termStatistics(documents, wanted)).map(
              ({ document, score }) => [document.note, score],
            ),
          )
        : undefined;
    const scored = fts
      ? candidates.map((document) => ({
          document,
          score: scopedScores
            ? (scopedScores.get(document.note) ?? 0)
            : fts.matches.get(document.note.id)!.score,
        }))
      : scoreDocuments(documents, termStatistics(documents, wanted));
    const ranks = new Map<Note, number>();
    if (wanted.length > 1) {
      const phrase = new RegExp(
        "(?<![\\p{L}\\p{N}])" +
          RegExp.escape(input.query.trim()) +
          "(?![\\p{L}\\p{N}+#])",
        "iu",
      );
      for (const { note, counts } of documents) ranks.set(note, counts.size);
      for (const {
        document: { note },
      } of scored) {
        const { text, proposal } = note.value;
        if (phrase.test(text) || (proposal && phrase.test(proposal.text)))
          ranks.set(note, wanted.length + 1);
        else if (!ranks.has(note))
          ranks.set(note, countsFor(note.value).counts.size);
      }
    }
    scored.sort((a, b) => {
      const general =
        Number(a.document.note.value.scope === "general") -
        Number(b.document.note.value.scope === "general");
      if (general) return general;
      if (wanted.length > 1) {
        const difference =
          ranks.get(b.document.note)! - ranks.get(a.document.note)!;
        if (difference) return difference;
      }
      if (b.score !== a.score) return b.score - a.score;
      const byAge =
        Number(ages.has(a.document.note.record)) -
        Number(ages.has(b.document.note.record));
      if (byAge) return byAge;
      const byTime = createdTime(b.document) - createdTime(a.document);
      if (byTime !== 0) return byTime;
      if (a.document.source.prefix !== b.document.source.prefix)
        return a.document.source.prefix < b.document.source.prefix ? -1 : 1;
      return b.document.note.number - a.document.note.number;
    });
    const hidden = new Set<Note>();
    for (const page of pages) {
      if (scored.length === 0) break;
      const targets: Note[] = [];
      for (const entry of scored) {
        if (
          entry.document.order === page.index &&
          !ownerTag(entry.document.note.value.tags ?? [], config)
        )
          targets.push(entry.document.note);
      }
      if (!targets.length) continue;
      const replacements =
        page.bound === 0 && !fts
          ? indexNotes(page.records)
          : readReplacements(page.source, targets, page.records);
      for (const target of targets) {
        if (replacers(replacements, target, config, true).length > 0)
          hidden.add(target);
      }
    }
    const limit = input.limit ?? DEFAULT_LIMIT;
    // The walk is pinned to where it began: the first page's cursor carries, per source, a bound
    // just above its newest note then, so notes written during the walk are never in a later page
    // and ranks below the bound cannot shift under it.
    const pinned = pages.map((page) => {
      if (fts) return fts.pinned[page.index]!;
      if (page.bound !== 0) return page.bound;
      const first = page.records[0];
      return first ? first.number + 1 : -1;
    });
    const encode = (values: readonly number[], at: number) =>
      `${cursorDigest}:${values.map((value) => (value === -1 ? "x" : String(value))).join(".")}:${at}${Number.isFinite(expires) ? `~${expires}` : ""}${fts ? "i" : ""}`;
    const olderBounds = pages.map((page) => {
      if (fts) return -1;
      const oldest = page.records[page.records.length - 1];
      return page.older && oldest ? oldest.number : -1;
    });
    const localSkip = fts ? skip - batch * SEARCH_WINDOW : skip;
    const next =
      localSkip + limit < scored.length
        ? encode(pinned, skip + limit)
        : fts?.hasMore
          ? encode(pinned, (batch + 1) * SEARCH_WINDOW)
          : olderBounds.some((bound) => bound !== -1)
            ? encode(olderBounds, 0)
            : undefined;
    const visible = (entry: (typeof scored)[number]) =>
      !hidden.has(entry.document.note);
    const hits = scored.slice(localSkip, localSkip + limit).filter(visible);
    const result = {
      hits: hits.map(({ document, score }) => {
        const { note, source } = document;
        const served = document.served ?? searchText(note, wanted);
        return {
          ...row(source, note),
          ...(ages.has(note.record) ? { age: ages.get(note.record) } : {}),
          ...factFields(source, note.record),
          ...(pendingNotices.has(note) ? { pendingProposal: true } : {}),
          score: Math.round(score * 1000) / 1000,
          trust: served.trust,
          snippet: fence(
            snippet(served.text, wanted),
            served.source,
            note.record.updatedAt,
          ),
        };
      }),
      matched: scored.filter(visible).length,
      scanned: fts?.scanned ?? candidates.length,
      ...(unreachable.length === 0 ? {} : { unreachable }),
      truncated: next !== undefined,
      ...(next === undefined ? {} : { next }),
    };
    if (
      cursorDigest === digestOf(sources, ownEmpty, !!fts) &&
      (services.now?.() ?? Date.now()) < expires
    )
      return result;
    if (input.cursor !== undefined) fail("INPUT_INVALID", cursorMismatch);
    if (attempt === 0) return search({ input, config, services }, 1);
    if (attempt === 1 && services.searchIndex) {
      const { searchIndex: _index, ...plain } = services;
      return search({ input, config, services: plain }, 2);
    }
    fail("UNAVAILABLE", "Notes changed during search. Search again.");
  },

  "memory.list": async ({
    input,
    config = {},
    services,
  }: {
    input: {
      level?: Level;
      kind?: "note" | "brainstorm";
      scope?: string;
      tag?: string;
      includeExpired?: boolean;
      after?: string;
      limit?: number;
    };
    config?: MemoryConfig;
    services: Services;
  }) => {
    const level =
      input.level ?? (services.levels.inProject ? "project" : "device");
    if (level === "project") requireProject(services);
    const source =
      level === "device"
        ? deviceSource(services.state)
        : await ownProject(services);
    if (!source) return { notes: [], truncated: false };
    const records = notePage(source, {
      ...(input.after === undefined
        ? {}
        : { before: Number(input.after.slice("n:".length)) }),
      limit: SEARCH_WINDOW,
      descending: true,
    });
    const index = readReplacements(source, records);
    const nowMs = services.now?.() ?? Date.now();
    const limit = input.limit ?? NOTES_DEFAULT;
    const notes: object[] = [];
    let bytes = 64;
    let truncated = records.length === SEARCH_WINDOW;
    let examined: number | undefined;
    for (const note of records) {
      const { value } = note;
      const { age } = freshness(source, note, nowMs);
      if (
        age !== "archived" &&
        value.deleted !== true &&
        (input.includeExpired === true || !isExpired(value, nowMs)) &&
        (input.kind === undefined || (value.kind ?? "note") === input.kind) &&
        (input.scope === undefined || value.scope === input.scope) &&
        (input.tag === undefined || value.tags.includes(input.tag)) &&
        replacers(index, note, config).length === 0
      ) {
        const entry = {
          ...row(source, note),
          ...(age ? { age } : {}),
          ...(value.kind === undefined ? {} : { kind: value.kind }),
          text: fence(
            value.text,
            noteSourceId(value, note.id),
            note.record.updatedAt,
          ),
        };
        const size = serializedBytes(entry) + 1;
        if (
          notes.length >= limit ||
          (notes.length > 0 && bytes + size > LIST_BYTES)
        ) {
          truncated = true;
          break;
        }
        notes.push(entry);
        bytes += size;
      }
      examined = note.number;
    }
    return {
      notes,
      truncated,
      ...(truncated ? { next: `n:${examined}` } : {}),
    };
  },

  "memory.show": async ({
    input,
    config = {},
    services,
  }: {
    input: { id: string; revision?: number };
    config?: MemoryConfig;
    services: Services;
  }) => {
    input = { ...input, id: readRef(services.state, input.id) };
    const found = await sourceFor(services, input.id);
    if (unreached(found)) {
      if (found.status === "not_found") return { status: "not_found" as const };
      return { status: "unavailable" as const, project: found.ref };
    }
    const initial = found.source.state.get(noteKey(found.number));
    if (!initial) return { status: "not_found" as const };
    const resolved = followMoved(
      services,
      found.source,
      initial,
      (initial.value as NoteValue).movedTo !== undefined &&
        services.levels.inProject
        ? await ownProject(services)
        : undefined,
    );
    if ("status" in resolved) return resolved;
    const { source, record, value, id } = resolved;
    const { age } = freshness(source, resolved, services.now?.() ?? Date.now());
    const movedFrom = "movedFrom" in resolved ? resolved.movedFrom : undefined;
    if (value.deleted === true)
      return value.movedTo === undefined
        ? {
            status: "forgotten" as const,
            ...audit(value.approval, `memory:${qualified(input.id)}`),
          }
        : movedPointer(value.movedTo, services);
    const index = readReplacements(source, [resolved]);
    const replacedBy = replacers(index, resolved, config);
    if (
      input.revision === undefined ||
      (input.revision === record.revision &&
        !value.previous.some((entry) => entry.revision === input.revision)) ||
      input.revision === value.textRevision
    )
      return {
        status: "found" as const,
        note: {
          ...present(
            source,
            id,
            record,
            value,
            value.text,
            shown(source.state, record, value),
            movedFrom,
            replacedBy,
          ),
          ...(age ? { age } : {}),
          ...factFields(source, record),
        },
      };
    const older = value.previous.find(
      (entry) => entry.revision === input.revision,
    );
    if (!older) return { status: "version_unavailable" as const };
    return {
      status: "found" as const,
      note: present(
        source,
        id,
        record,
        value,
        older.text,
        shown(source.state, record, value),
        movedFrom,
        replacedBy,
        input.revision,
      ),
    };
  },

  "memory.propose-forget": async ({
    input,
    services,
  }: {
    input: { id: string; expectRevision?: number; withdraw?: boolean };
    services: Services;
  }) => {
    const id = readRef(services.state, input.id);
    const found = await sourceFor(services, id);
    if (unreached(found)) return { status: "not_found" as const, id };
    const { source, number } = found;
    if (source.readOnly) return { status: "read_only" as const, id };
    const key = noteKey(number);
    const existing = source.state.get(key);
    if (!existing) return { status: "not_found" as const, id };
    const old = existing.value as NoteValue;
    if (old.deleted === true)
      return { status: "already_forgotten" as const, id };
    const withdraw = input.withdraw === true;
    if ((old.proposedForget === true) !== withdraw)
      return {
        status: withdraw
          ? ("not_proposed" as const)
          : ("already_proposed" as const),
        id,
        note: present(source, id, existing, old, old.text),
      };
    const { proposedForget: _proposal, ...kept } = old;
    const value: NoteValue = {
      ...kept,
      textRevision: old.textRevision ?? existing.revision,
      ...(withdraw ? {} : { proposedForget: true as const }),
    };
    const record = source.state.put(key, value, {
      expectRevision: input.expectRevision ?? existing.revision,
    });
    return {
      status: withdraw ? ("withdrawn" as const) : ("proposed" as const),
      id,
      note: present(source, id, record, value, value.text),
    };
  },

  "memory.forget": async ({
    input,
    config = {},
    services,
  }: {
    input: {
      id: string;
      expectRevision?: number;
      undo?: boolean;
      approval?: Approval;
    };
    config?: MemoryConfig;
    services: Services;
  }) => {
    input = { ...input, id: readRef(services.state, input.id) };
    const found = await sourceFor(services, input.id);
    if (unreached(found)) {
      approved(input.approval, "memory.forget");
      return { status: "not_found" as const, id: qualified(input.id) };
    }
    const { source, number } = found;
    if (source.readOnly) {
      approved(input.approval, "memory.forget");
      return { status: "read_only" as const, id: qualified(input.id) };
    }
    const key = noteKey(number);
    const existing = source.state.get(key);
    if (!existing) {
      approved(input.approval, "memory.forget");
      return { status: "not_found" as const, id: qualified(input.id) };
    }
    const old = existing.value as NoteValue;
    const approval = approved(
      input.approval,
      "memory.forget",
      ownerTag(
        old.deleted === true ? (old.forgotten?.tags ?? []) : old.tags,
        config,
      ),
    );
    if (input.undo && old.deleted && old.forgotten) {
      const problem = services.levels.memoryProblem?.({
        ...old.forgotten,
        approval,
      });
      if (problem) fail("INPUT_INVALID", qualified(input.id) + ": " + problem);
    }
    const affected = old.deleted === true ? old.forgotten : old;
    if (
      affected?.tags.includes("rule") &&
      (old.deleted === true) === (input.undo === true)
    )
      await confirmRule(
        services,
        (input.undo ? "Restore " : "Forget ") + input.id,
        affected,
      );
    if (input.undo === true) {
      if (old.deleted !== true)
        return { status: "not_forgotten" as const, id: qualified(input.id) };
      if (old.movedTo !== undefined || old.forgotten === undefined)
        return { status: "undo_unavailable" as const, id: qualified(input.id) };
      const value = deviceRule(source, {
        ...old.forgotten,
        approval,
      });
      const record = source.state.put(key, value, {
        expectRevision: input.expectRevision ?? existing.revision,
      });
      rememberRule(services, source, key, value);
      return {
        status: "restored" as const,
        id: qualified(input.id),
        note: present(source, qualified(input.id), record, value, value.text),
      };
    }
    if (old.deleted === true)
      return { status: "already_forgotten" as const, id: qualified(input.id) };
    source.state.put(
      key,
      {
        ...TOMBSTONE,
        forgotten: {
          ...old,
          textRevision: old.textRevision ?? existing.revision,
        },
        approval,
      },
      {
        expectRevision: input.expectRevision ?? existing.revision,
      },
    );
    await services.searchIndex?.purge(source.prefix);
    return { status: "forgotten" as const, id: qualified(input.id) };
  },

  "memory.move": async function move({
    input: request,
    config = {},
    services,
    deadline,
    onReplaced,
  }: {
    input:
      | {
          id: string;
          to: Level;
          expectRevision: number;
          keep?: boolean;
        }
      | {
          scope: string;
          to: "project";
          limit?: number;
        };
    config?: MemoryConfig;
    services: Services;
    deadline?: number;
    onReplaced?: () => void;
  }): Promise<object> {
    const input =
      "id" in request
        ? { ...request, id: readRef(services.state, request.id) }
        : request;
    if ("scope" in input) {
      requireProject(services);
      const limit = input.limit ?? 25;
      const reserveMs =
        deadline === undefined
          ? 1_000
          : Math.max(1_000, (deadline - Date.now()) / 10);
      let destination: Source | undefined;
      const refused: string[] = [];
      const source = deviceSource(services.state);
      const scope = input.scope;
      let complete = false;
      let slowestPageMs = 0;
      let slowestReadMs = 0;
      let records: ReturnType<typeof notePage> = [];
      let index = 0;
      let after = 0;
      let end = false;
      const moved: { id: string; to: string }[] = [];
      let skipped = 0;
      let stopped: { id: string; code: string } | undefined;
      let slowestMoveMs = 0;
      // Replaying transfer markers does not measure the cost of a fresh destination write.
      let probed = false;
      // Buffered notes need both the marker re-check and the pre-retirement destination read pass.
      const affordable = (overhead = slowestPageMs + reserveMs) => {
        if (deadline === undefined) return 25;
        const left = deadline - Date.now();
        return moved.length === 0
          ? Number(left >= Math.max(1_000, slowestMoveMs))
          : Math.max(
              0,
              Math.floor(
                (left - overhead) /
                  Math.max(1, slowestMoveMs + 2 * slowestReadMs),
              ),
            );
      };
      for (;;) {
        const size = Math.min(probed ? 25 : 1, limit - moved.length);
        const group: ReturnType<typeof notePage> = [];
        let irregular: ReturnType<typeof notePage>[number] | undefined;
        let deferred = false;
        for (;;) {
          const readPage = index === records.length;
          if (readPage && end) {
            complete = moved.length === 0;
            break;
          }
          const note = readPage ? undefined : records[index]!;
          if (
            note &&
            (note.value.deleted === true || note.value.scope !== scope)
          ) {
            index += 1;
            continue;
          }
          if (
            note &&
            services.levels.memoryProblem?.({
              ...note.value,
              links: qualifiedLinks(note.value.links),
              ...factFields(source, note.record),
            })
          ) {
            refused.push(note.id);
            skipped++;
            index++;
            continue;
          }
          if (note?.value.tags.includes("rule")) {
            skipped++;
            index++;
            continue;
          }
          if (note && group.length === size) break;
          const first = !readPage && moved.length === 0;
          const needed =
            (readPage ? slowestPageMs : slowestReadMs) +
            group.length * (slowestMoveMs + 2 * slowestReadMs) +
            (first ? 1_000 : reserveMs);
          const collected = Date.now();
          const left = deadline === undefined ? Infinity : deadline - collected;
          if (first ? left < needed : left <= needed) {
            deferred = true;
            break;
          }
          if (readPage) {
            records = notePage(source, {
              after,
              limit: LIST_LIMIT,
              descending: false,
            });
            index = 0;
            after = records.at(-1)?.number ?? after;
            end = records.length < LIST_LIMIT;
            slowestPageMs = Math.max(slowestPageMs, Date.now() - collected);
          } else if (note) {
            destination ??= await writeTarget(services, "project");
            const current = source.state.get(note.record.key);
            const regular =
              current &&
              current.revision === note.record.revision &&
              (current.value as NoteValue).deleted !== true &&
              !destination.state.get(`${TRANSFER_PREFIX}${note.id}`);
            const replaced = regular && activeReplacer(source, note, config);
            slowestReadMs = Math.max(slowestReadMs, Date.now() - collected);
            if (replaced) {
              skipped += 1;
              index += 1;
              continue;
            }
            if (!regular) {
              irregular = note;
              break;
            }
            group.push(note);
            index += 1;
          }
          if (group.length === size && size > 0) break;
        }
        const fresh = group.length > 0;
        if (!fresh) {
          if (!irregular) break;
          group.push(irregular);
          index += 1;
        }
        const trim = (count: number) => {
          if (count >= group.length) return;
          group.length = count;
          // The next call scans from zero and finds every deferred live source again.
          deferred = true;
        };
        trim(affordable());
        if (group.length === 0) break;
        const target = destination!;
        const started = Date.now();
        let failedNote = group[0]!;
        try {
          const placed =
            group.length === 1
              ? undefined
              : committed(() => {
                  // A competing transfer must be reconciled through the single-note path.
                  if (
                    group.some((note) =>
                      target.state.get(`${TRANSFER_PREFIX}${note.id}`),
                    )
                  )
                    return undefined;
                  const counter = readCounter(target.state, NOTE_COUNTER);
                  const entries: BatchEntry[] = [];
                  const destinations = group.map((note, i) => {
                    const at = counter.last + i + 1;
                    entries.push(
                      {
                        key: noteKey(at),
                        value: moveCopy(
                          source,
                          note.record,
                          note.value,
                          note.id,
                        ),
                        expectRevision: 0,
                      },
                      {
                        key: `${TRANSFER_PREFIX}${note.id}`,
                        value: {
                          number: at,
                          revision: 1,
                          sourceRevision: note.record.revision,
                        } satisfies Transfer,
                        expectRevision: 0,
                      },
                    );
                    return idIn(target, at);
                  });
                  trim(affordable());
                  if (group.length === 0) return [];
                  const replaced = placeMove(
                    services,
                    source,
                    target,
                    group,
                    config,
                    [
                      {
                        key: NOTE_COUNTER,
                        value: { last: counter.last + group.length },
                        expectRevision: counter.revision,
                      },
                      ...entries.slice(0, group.length * 2),
                    ],
                  );
                  if (replaced) return undefined;
                  return destinations.slice(0, group.length);
                });
          let retired = 0;
          if (placed) {
            const tombstones: BatchEntry[] = [];
            for (const [i, note] of group.entries()) {
              const checked = Date.now();
              const recorded = target.state.get(`${TRANSFER_PREFIX}${note.id}`)
                ?.value as Transfer | undefined;
              const current = recorded
                ? target.state.get(noteKey(recorded.number))
                : undefined;
              const settled = settledTransfer(
                target,
                note.id,
                note.record.revision,
                recorded,
                current,
              );
              slowestReadMs = Math.max(slowestReadMs, Date.now() - checked);
              if (
                !settled ||
                !("at" in settled) ||
                idIn(target, settled.at) !== placed[i]
              )
                break;
              tombstones.push({
                key: note.record.key,
                value: { ...TOMBSTONE, movedTo: placed[i] },
                expectRevision: note.record.revision,
              });
            }
            // Retired sources cannot be deferred: reserve their read-back before committing them.
            trim(affordable(reserveMs));
            tombstones.length = Math.min(tombstones.length, group.length);
            try {
              if (tombstones.length === 1) {
                const tombstone = tombstones[0]!;
                source.state.put(tombstone.key, tombstone.value, {
                  expectRevision: tombstone.expectRevision,
                });
              } else if (tombstones.length > 1)
                source.state.putMany(tombstones);
              retired = tombstones.length;
              if (retired > 0) await services.searchIndex?.purge(source.prefix);
            } catch (error) {
              if (!conflict(error)) throw error;
              // Reconcile every destination again through single-note moves after a failed batch.
            }
          }
          for (const [i, note] of group.entries()) {
            failedNote = note;
            const noteStarted = Date.now();
            const single = !placed || i >= retired;
            if (single && stopped) break;
            if (single && affordable(reserveMs) === 0) {
              deferred = true;
              break;
            }
            const skippedBefore = skipped;
            const to = single
              ? (
                  (await move({
                    input: {
                      id: note.id,
                      to: "project",
                      expectRevision: note.record.revision,
                    },
                    services,
                    config,
                    onReplaced: () => {
                      skipped += 1;
                    },
                  })) as { to: string }
                ).to
              : placed[i]!;
            if (skipped !== skippedBefore) continue;
            if (single && (!to || !to.startsWith(`${target.prefix}/`))) {
              stopped ??= { id: note.id, code: "VERIFY_FAILED" };
              break;
            }
            moved.push({ id: note.id, to });
            const ref = parseRef(to);
            const destination =
              ref?.level === "project" &&
              target.prefix === `project/${ref.project}`
                ? target.state.get(noteKey(ref.number))
                : undefined;
            const tombstone = source.state.get(note.record.key)?.value as
              NoteValue | undefined;
            const value = destination?.value as NoteValue | undefined;
            const drifted = (note: (typeof group)[number], to: string) =>
              !value ||
              value.deleted === true ||
              value.scope !== input.scope ||
              value.validTo !== note.value.validTo ||
              value.text !== note.value.text ||
              canonical(value.tags) !== canonical(note.value.tags) ||
              canonical(value.links) !==
                canonical(qualifiedLinks(note.value.links)) ||
              tombstone?.deleted !== true ||
              tombstone.movedTo !== to;
            if (drifted(note, to))
              stopped ??= { id: note.id, code: "VERIFY_FAILED" };
            if (fresh) probed = true;
            slowestMoveMs = Math.max(slowestMoveMs, Date.now() - noteStarted);
            if (single && stopped) break;
          }
          slowestMoveMs = Math.max(
            slowestMoveMs,
            (Date.now() - started) / Math.max(1, group.length),
          );
        } catch (error) {
          const code = (error as { error?: { code?: string } } | null)?.error
            ?.code;
          if (code !== "REVISION_CONFLICT" && code !== "TRANSFER_CONFLICT")
            throw error;
          stopped = { id: failedNote.id, code };
        }
        if (stopped || deferred) break;
      }
      if (!complete && moved.length === 0)
        fail(
          stopped?.code ?? "INSUFFICIENT_BUDGET",
          stopped
            ? `Scope move stopped at ${stopped.id}; resolve ${stopped.code} before retrying`
            : 'Scope move made no progress within its budget. Increase blocks.memory.operationTimeouts["memory.move"] in .forge/config.yaml and any lower runtime.timeoutMs or embedding timeout ceiling, then retry.',
        );
      return {
        status: "moved" as const,
        moved,
        complete,
        ...(skipped > 0 ? { skipped } : {}),
        ...(refused.length ? { refused } : {}),
        ...(stopped ? { stopped } : {}),
        ...(!complete
          ? {
              next: `${services.commandsFor?.("memory.move")[0] ?? "forge memory move"} --scope ${input.scope} --to project --limit ${limit}`,
            }
          : {}),
      };
    }
    const found = await sourceFor(services, input.id);
    if (unreached(found))
      return { status: "not_found" as const, id: qualified(input.id) };
    const { source, number } = found;
    if (source.readOnly)
      return { status: "read_only" as const, id: qualified(input.id) };
    const key = noteKey(number);
    const existing = source.state.get(key);
    if (!existing)
      return { status: "not_found" as const, id: qualified(input.id) };
    const value = existing.value as NoteValue;
    // A finished move answers the same way every time it is repeated.
    if (value.deleted === true)
      return value.movedTo === undefined
        ? { status: "forgotten" as const, id: qualified(input.id) }
        : {
            status: "moved" as const,
            id: qualified(input.id),
            to: value.movedTo,
            transfer: qualified(input.id),
          };
    if (source.level === input.to)
      return { status: "same_level" as const, id: qualified(input.id) };
    if (existing.revision !== input.expectRevision)
      fail(
        "REVISION_CONFLICT",
        `${qualified(input.id)} is at revision ${existing.revision}; read it again and move that revision`,
      );
    const copy = moveCopy(source, existing, value, input.id);
    const problem = services.levels.memoryProblem?.({
      ...copy,
      ...factFields(source, existing),
    });
    if (problem) fail("INPUT_INVALID", qualified(input.id) + ": " + problem);
    if (value.tags.includes("rule"))
      await confirmRule(
        services,
        "Move " + input.id + " to " + input.to,
        value,
      );
    const note = noteOf(source, existing);
    const refuseReplaced = (id: string) => {
      if (!onReplaced) fail("REPLACED_NOTE", `${note.id} is replaced by ${id}`);
      onReplaced();
      return {};
    };
    const beforeOpen = activeReplacer(source, note, config);
    if (beforeOpen) return refuseReplaced(beforeOpen);
    const target = await writeTarget(services, input.to);
    const afterOpen = activeReplacer(source, note, config);
    if (afterOpen) return refuseReplaced(afterOpen);
    // The source's id is the transfer's identity. The destination records it beside the copy in
    // the same transaction, so a retry after a failure between the two stores finds the copy it
    // already made instead of making another.
    const marker = `${TRANSFER_PREFIX}${qualified(input.id)}`;
    // The transfer record names the copy and the revisions it was made at: the copy's own revision
    // and the source revision it was taken from. The copy and its record commit together, so a
    // destination at another revision was changed after the transfer, never left half-made.
    const placed = committed(
      ():
        | {
            readonly at: number;
            readonly settled: boolean;
            readonly edited?: true;
          }
        | { readonly replaced: string }
        | { readonly conflict: string } => {
        const made = target.state.get(marker);
        const recorded = made?.value as Transfer | undefined;
        const counter = readCounter(target.state, NOTE_COUNTER);
        const at = recorded?.number ?? counter.last + 1;
        const current = target.state.get(noteKey(at));
        const settled = settledTransfer(
          target,
          input.id,
          existing.revision,
          recorded,
          current,
          input.keep === true,
        );
        if (settled) return settled;
        // The first copy, or a transfer record whose copy never landed.
        const written = (current?.revision ?? 0) + 1;
        const replaced = placeMove(services, source, target, [note], config, [
          ...(recorded
            ? []
            : [
                {
                  key: NOTE_COUNTER,
                  value: { last: at },
                  expectRevision: counter.revision,
                },
              ]),
          {
            key: noteKey(at),
            value: deviceRule(target, { ...copy }),
            expectRevision: current?.revision ?? 0,
          },
          {
            key: marker,
            value: {
              number: at,
              revision: written,
              sourceRevision: existing.revision,
            } satisfies Transfer,
            expectRevision: made?.revision ?? 0,
          },
        ]);
        if (replaced) return { replaced };
        return { at, settled: false };
      },
    );
    if ("replaced" in placed) return refuseReplaced(placed.replaced);
    if ("conflict" in placed) return fail("TRANSFER_CONFLICT", placed.conflict);
    if (!placed.edited)
      rememberRule(services, target, noteKey(placed.at), copy);
    const to = idIn(target, placed.at);
    if (input.keep === true)
      return {
        status: "copied" as const,
        id: qualified(input.id),
        to,
        transfer: qualified(input.id),
      };
    // Retiring the source comes last: until it commits, the source still holds the note.
    source.state.put(
      key,
      { ...TOMBSTONE, movedTo: to },
      { expectRevision: existing.revision },
    );
    await services.searchIndex?.purge(source.prefix);
    return {
      status: "moved" as const,
      id: qualified(input.id),
      to,
      transfer: qualified(input.id),
    };
  },

  "memory.export": async ({
    input,
    config = {},
    services,
  }: {
    input: { level: Level; scope?: string; after?: number };
    config?: MemoryConfig;
    services: Services;
  }) => {
    const source =
      input.level === "device"
        ? deviceSource(services.state)
        : services.levels.inProject
          ? await ownProject(services)
          : fail(
              "LEVEL_UNAVAILABLE",
              'This host serves no project, so it cannot export level "project".',
            );
    const origin =
      source?.origin.level === "project"
        ? { project: source.origin.project }
        : {};
    // A project with no identity yet has no notes.
    if (!source)
      return {
        format: "forge.memory.export/2" as const,
        level: input.level,
        count: 0,
        truncated: false,
        notes: [],
      };
    // Read one page of records after the cursor; forgotten and out-of-scope ones are passed over
    // but still move the cursor, so a long run of them never stalls a walk.
    const records = notePage(source, {
      after: input.after ?? 0,
      limit: EXPORT_READ,
      descending: false,
    });
    // One chunk is what a single restore accepts and what the runtime lets one call return.
    const chosen: typeof records = [];
    let chars = 0;
    let examined: number | undefined;
    let stopped = false;
    for (const note of records) {
      const live =
        note.value.deleted !== true &&
        (input.scope === undefined || note.value.scope === input.scope);
      if (live) {
        // A note weighs its text and every proposal it carries, so a long history cannot push a page over.
        const trailBytes = (trail: readonly string[] | undefined) =>
          (trail ?? []).reduce((sum, entry) => sum + serializedBytes(entry), 0);
        const weight =
          serializedBytes(note.value.text) +
          trailBytes(note.value.rawTrail) +
          [
            ...(note.value.proposal ? [note.value.proposal] : []),
            ...(note.value.rejectedProposals ?? []),
          ].reduce(
            (sum, entry) =>
              sum + serializedBytes(entry.text) + trailBytes(entry.rawTrail),
            0,
          );
        if (chosen.length === 0 && weight > 900_000)
          fail(
            "INPUT_INVALID",
            `Note ${note.id} alone exceeds the export page budget; shorten its text or raw trail and retry`,
          );
        if (
          chosen.length >= CHUNK_NOTES ||
          (chosen.length > 0 && chars + weight > CHUNK_CHARS)
        ) {
          stopped = true;
          break;
        }
        chosen.push(note);
        chars += weight;
      }
      examined = note.number;
    }
    const more = stopped || records.length === EXPORT_READ;
    const replacements = readReplacements(source, chosen);
    const exportRelations = (note: Note) => {
      const refs = relations(replacements, note, config);
      const pending = note.value.restored?.pending;
      if (!pending?.length) return refs;
      const { replaces, ...rest } = refs;
      const retained = replaces?.filter((id) => {
        if (!pending.includes(id)) return true;
        const target = source.state.get(noteKey(parseRef(id)!.number));
        return (
          !target || replacementMatches(note.value, noteOf(source, target))
        );
      });
      return retained?.length ? { ...rest, replaces: retained } : rest;
    };
    // A bundle that carries proposal state is a newer format, so a restorer that predates it
    // refuses the bundle instead of reading a proposed note as an accepted one.
    const waiting = chosen.some(
      (note) =>
        note.value.status !== undefined ||
        note.value.proposal !== undefined ||
        (note.value.rejectedProposals?.length ?? 0) > 0,
    );
    const proposalOut = (proposal: Proposal, id: string) => ({
      text: {
        kind: "untrusted" as const,
        ...proposalText(proposal, id),
      },
      ...(proposal.scope === undefined ? {} : { scope: proposal.scope }),
      ...(proposal.validTo === undefined ? {} : { validTo: proposal.validTo }),
      ...(proposal.kind === undefined ? {} : { kind: proposal.kind }),
      ...(proposal.date === undefined ? {} : { date: proposal.date }),
      ...(proposal.rawTrail === undefined
        ? {}
        : { rawTrail: [...proposal.rawTrail] }),
      tags: [...proposal.tags],
      links: qualifiedLinks(proposal.links),
      at: proposal.at,
      ...(proposal.withdrawn === undefined
        ? {}
        : {
            withdrawn: {
              by: proposal.withdrawn.by,
              reason: {
                kind: "untrusted" as const,
                source: `memory:${id}:withdrawn`,
                text: proposal.withdrawn.reason,
              },
              at: proposal.withdrawn.at,
            },
          }),
    });
    const exportHistory = (note: Note) => {
      const versions = shown(source.state, note.record, note.value, false);
      return {
        ...dates(source.state, note.record, note.value),
        changedAt: contentTime(source.state, note.record, note.value),
        textAt: versions.at(-1)!.at,
        ...verification(source, note),
        versions,
      };
    };
    const bundle = {
      format: waiting
        ? ("forge.memory.export/3" as const)
        : ("forge.memory.export/2" as const),
      level: input.level,
      ...origin,
      count: chosen.length,
      truncated: more,
      ...(more && examined !== undefined ? { next: examined } : {}),
      notes: chosen.map((note) => ({
        id: note.id,
        revision: note.record.revision,
        ...factFields(source, note.record),
        history: exportHistory(note),
        ...(note.value.scope === undefined ? {} : { scope: note.value.scope }),
        ...(note.value.validTo === undefined
          ? {}
          : { validTo: note.value.validTo }),
        ...(note.value.kind === undefined ? {} : { kind: note.value.kind }),
        ...(note.value.date === undefined ? {} : { date: note.value.date }),
        ...(note.value.rawTrail === undefined
          ? {}
          : { rawTrail: [...note.value.rawTrail] }),
        tags: [...note.value.tags],
        ...exportRelations(note),
        links: qualifiedLinks(note.value.links),
        ...(note.value.from === undefined ? {} : { from: note.value.from }),
        text: {
          kind: "untrusted" as const,
          source: noteSourceId(note.value, note.id),
          text: note.value.text,
        },
        ...(note.value.status === undefined
          ? {}
          : { status: note.value.status }),
        ...(note.value.proposal === undefined
          ? {}
          : { proposal: proposalOut(note.value.proposal, note.id) }),
        ...(note.value.rejectedProposals?.length
          ? {
              rejectedProposals: note.value.rejectedProposals.map((entry) =>
                proposalOut(entry, note.id),
              ),
            }
          : {}),
      })),
    };
    for (const note of bundle.notes) {
      const problem = services.levels.memoryProblem?.(note);
      if (problem) fail("INPUT_INVALID", note.id + ": " + problem);
    }
    return bundle;
  },

  "memory.restore": async ({
    input,
    config = {},
    services,
  }: {
    input: {
      format:
        | "forge.memory.export/1"
        | "forge.memory.export/2"
        | "forge.memory.export/3";
      level?: Level;
      project?: ProjectIdentity;
      truncated?: boolean;
      restoreId?: string;
      approval?: Approval;
      notes: readonly {
        id: string;
        subject?: string;
        predicate?: string;
        history?: {
          createdAt: string;
          createdAtApprox?: true;
          changedAt: string;
          textAt: string;
          last_verified_at?: number;
          versions: { revision: number; at: string }[];
        };
        scope?: string;
        validTo?: string;
        kind?: "note" | "brainstorm";
        date?: string;
        rawTrail?: readonly string[];
        tags: readonly string[];
        links: readonly string[];
        replaces?: readonly string[];
        from?: string;
        text: { text: string; source?: string };
        status?: "proposed" | "rejected" | "withdrawn";
        proposal?: RestoredProposal;
        rejectedProposals?: readonly RestoredProposal[];
      }[];
    };
    config?: MemoryConfig;
    services: Services;
  }) => {
    // Notes go back to the level they were exported from, in the store this call reaches: the
    // device, or the caller's own project. An export from before levels holds device notes.
    const level: Level =
      input.format === "forge.memory.export/1"
        ? "device"
        : (input.level ?? "device");
    const now = services.now?.() ?? Date.now();
    const notes = input.notes.map((note) => {
      const problem = services.levels.memoryProblem?.(note);
      if (problem) fail("INPUT_INVALID", note.id + ": " + problem);
      if (
        (note.subject !== undefined || note.predicate !== undefined) &&
        (note.tags.includes("rule") || !note.history)
      )
        fail(
          "INPUT_INVALID",
          "Keyed imports require ordinary notes with history.",
        );
      const h = note.history;
      if (
        h &&
        ([
          h.createdAt,
          h.changedAt,
          h.textAt,
          ...h.versions.map((v) => v.at),
        ].some((at) => !validUtcIso(at) || Date.parse(at) > now) ||
          (h.last_verified_at !== undefined &&
            (!Number.isFinite(h.last_verified_at) || h.last_verified_at > now)))
      )
        fail(
          "INPUT_INVALID",
          "Invalid or future memory history for " + note.id,
        );
      if (note.date !== undefined && !validDay(note.date))
        fail(
          "INPUT_INVALID",
          `Note ${note.id} carries an invalid date: ${note.date}`,
        );
      if (
        (note.validTo !== undefined && !validUtcIso(note.validTo)) ||
        (typeof note.proposal?.validTo === "string" &&
          !validUtcIso(note.proposal.validTo)) ||
        note.rejectedProposals?.some(
          (entry) =>
            typeof entry.validTo === "string" && !validUtcIso(entry.validTo),
        )
      )
        fail(
          "INPUT_INVALID",
          `Note ${note.id} carries an invalid validTo: ${VALID_TO_ERROR}`,
        );
      if (note.from !== undefined && !parseRef(note.from)?.number)
        fail("INPUT_INVALID", `Note ${note.id} carries an invalid origin`);
      const ref = parseRef(note.id);
      const replacements = new Set<number>();
      if ((note.replaces?.length ?? 0) > 8)
        fail("INPUT_INVALID", "A note can replace at most eight notes");
      for (const id of note.replaces ?? []) {
        const link = parseRef(id);
        if (!ref || link?.level !== ref.level)
          fail(
            "INPUT_INVALID",
            `Expected a replacement at the same level: ${id}`,
          );
        if (link.project !== ref.project)
          fail("INPUT_INVALID", `Replacement is in another project: ${id}`);
        if (link.number === 0 || link.number >= ref.number)
          fail("INPUT_INVALID", `Expected an earlier note: ${id}`);
        replacements.add(link.number);
      }
      return { note, ref, replacements };
    });
    const continuation = input.restoreId;
    const paged = input.truncated === true || continuation !== undefined;
    const sourceProject = input.project?.id ?? notes[0]?.ref?.project;
    const fromSource = ({ ref }: (typeof notes)[number]) =>
      ref?.level === level && ref.project === sourceProject;
    if ((paged || level === "project") && !notes.every(fromSource))
      fail("INPUT_INVALID", "The restore page contains other source notes");
    if (continuation !== undefined && input.approval?.by !== "owner")
      approved(input.approval, "memory.restore", "a restore continuation");
    const target = await writeTarget(services, level);
    const { state } = target;
    const firstKey =
      paged && continuation === undefined
        ? "restore-page/" +
          services.crypto.sha256(canonical([level, sourceProject, input.notes]))
        : undefined;
    const priorPage = firstKey ? state.get(firstKey)?.value : undefined;
    const restoreId =
      continuation ??
      (typeof priorPage === "string"
        ? priorPage
        : services.crypto.randomUUID());
    const restoreKey = `restore/${restoreId}`;
    const origin = sourceProject ?? level;
    const exportedProject = paged ? sourceProject : input.project?.id;
    const exported =
      level === "project" && exportedProject !== undefined
        ? `project/${exportedProject}/`
        : undefined;
    const crossProject =
      paged && exported !== undefined && `${target.prefix}/` !== exported;
    const refInExport = (link: string) =>
      exported && link.startsWith(exported) ? parseRef(link) : undefined;
    // One attempt, one transaction for the whole page and the counter that must stay ahead of it.
    // It commits against every note the scan read, so a change by another writer in between makes
    // it refuse with RESTORE_CONFLICT and write nothing.
    return attemptedOnce("RESTORE_CONFLICT", RESTORE_RACE, () => {
      let skipped = 0;
      // The existing notes the scan skipped or reported; the commit must still find them unchanged.
      const read: { key: string; expectRevision: number }[] = [];
      const conflicts: string[] = [];
      const entries: BatchEntry[] = [];
      if (continuation !== undefined || priorPage !== undefined) {
        const issued = state.get(restoreKey);
        if (!issued || issued.value !== origin)
          fail("INPUT_INVALID", "Unknown restore ID for this source and store");
        read.push({ key: restoreKey, expectRevision: issued.revision });
      } else if (firstKey) {
        entries.push({ key: firstKey, value: restoreId, expectRevision: 0 });
        entries.push({ key: restoreKey, value: origin, expectRevision: 0 });
      }
      const queued = new Set<string>();
      const restoredTargets = new Map<string, boolean>();
      const pendingWaits = new Map<number, Set<number>>();
      const relinked = (links: readonly string[], owner: number) =>
        qualifiedLinks(links).map((link) => {
          const r = refInExport(link);
          if (!r?.number) return link;
          const sid = `${exported}note-${r.number}`;
          const known = restoredTargets.get(sid);
          if (known === true) return `${target.prefix}/note-${r.number}`;
          if (known === false || !crossProject) return link;
          const key = noteKey(r.number);
          const got = state.get(key);
          read.push({ key, expectRevision: got?.revision ?? 0 });
          if (got) {
            const old = got.value as NoteValue;
            return old.deleted !== true && restoredFrom(old, restoreId, sid)
              ? `${target.prefix}/note-${r.number}`
              : link;
          }
          pendingWaits.set(
            r.number,
            (pendingWaits.get(r.number) ?? new Set<number>()).add(owner),
          );
          return link;
        });
      const adding: {
        key: string;
        note: (typeof input.notes)[number];
        source: string;
        number: number;
        replacements: Set<number>;
      }[] = [];
      let highest = 0;
      for (const { note, ref, replacements } of notes) {
        if (!ref || ref.level !== level) {
          conflicts.push(qualified(note.id));
          continue;
        }
        const key = noteKey(ref.number);
        const id = idIn(target, ref.number);
        const source =
          ref.project === undefined ? ref.level : `project/${ref.project}`;
        const sourceId = `${source}/note-${ref.number}`;
        if (!restoredTargets.has(sourceId))
          restoredTargets.set(sourceId, false);
        // A note is either never accepted (status) or accepted with a pending revision (proposal).
        if (note.status !== undefined && note.proposal !== undefined) {
          conflicts.push(id);
          continue;
        }
        highest = Math.max(highest, ref.number);
        const existing = state.get(key);
        if (existing) {
          read.push({ key, expectRevision: existing.revision });
          const old = existing.value as NoteValue;
          if (old.deleted !== true && old.text === note.text.text) {
            skipped += 1;
            const verified = restoredFrom(old, restoreId, sourceId);
            restoredTargets.set(sourceId, !paged || verified);
          } else conflicts.push(id);
          continue;
        }
        if (queued.has(key)) {
          conflicts.push(id);
          continue;
        }
        queued.add(key);
        restoredTargets.set(sourceId, true);
        adding.push({ key, note, source, number: ref.number, replacements });
      }
      const approval = approved(
        input.approval,
        "memory.restore",
        ownerTag(
          adding.flatMap(({ note }) => [
            ...note.tags,
            ...(note.proposal?.tags ?? []),
          ]),
          config,
        ),
      );
      // Restore approval covers the notes as they were exported. A proposed or rejected note, or a
      // pending revision, comes back in the same state and without approval: restoring never
      // accepts what the owner has not accepted.
      const restoredProposal = (
        entry: RestoredProposal,
        owner: number,
      ): Proposal => ({
        text: entry.text.text,
        ...(entry.scope === undefined ? {} : { scope: entry.scope }),
        ...(entry.validTo === undefined ? {} : { validTo: entry.validTo }),
        ...(entry.kind === undefined ? {} : { kind: entry.kind }),
        ...(entry.date === undefined ? {} : { date: entry.date }),
        ...(entry.rawTrail === undefined ? {} : { rawTrail: entry.rawTrail }),
        tags: entry.tags.filter((tag) => tag !== "rule"),
        links: relinked(entry.links, owner),
        at: entry.at,
        ...(entry.withdrawn === undefined
          ? {}
          : {
              withdrawn: {
                by: entry.withdrawn.by,
                reason: entry.withdrawn.reason.text,
                at: entry.withdrawn.at,
              },
            }),
      });
      // A bundle's own fields are never proof that the owner accepted a note: a new owner-tagged
      // note comes back proposed, whatever status the bundle claims, and only memory.accept serves it.
      let proposals = 0;
      for (const { key, note, source, number, replacements } of adding) {
        const sourceId = `${source}/note-${number}`;
        const label = note.text.source;
        const textSource =
          typeof label === "string" &&
          label.length <= 46 &&
          label.startsWith("memory:") &&
          label.includes("/") &&
          parseRef(label.slice(7))?.number &&
          !services.levels.memoryProblem?.({ text: label })
            ? label
            : undefined;
        const ownerTagged = ownerTag(note.tags, config) !== undefined;
        const status =
          note.status === "withdrawn"
            ? "withdrawn"
            : ownerTagged || note.status === "proposed"
              ? "proposed"
              : note.status === "rejected"
                ? "rejected"
                : undefined;
        // Text that waits for an owner accept must fit what memory.accept takes, or it could be
        // restored but never accepted unchanged. Notes that are never accepted (plain, rejected,
        // withdrawn, history) keep any size. Nothing is truncated; the restore refuses before it writes.
        const pending =
          status === "proposed"
            ? note.text.text
            : status === undefined
              ? note.proposal?.text.text
              : undefined;
        if (pending !== undefined && overLimit(pending))
          fail(
            "RESTORE_TEXT_TOO_LONG",
            `${qualified(note.id)} waits for owner accept but its text is longer than ${MAX_TEXT_CHARS} characters, the most memory.accept takes; nothing was restored. Shorten it in the export and retry.`,
          );
        if (ownerTagged && status === "proposed") proposals += 1;
        const replaces: string[] = [];
        const pendingLinks: string[] = [];
        for (const replaced of replacements) {
          const sourceId = `${source}/note-${replaced}`;
          const restoredTarget = restoredTargets.get(sourceId);
          if (restoredTarget === false) continue;
          if (restoredTarget === undefined) {
            const targetKey = noteKey(replaced);
            if (queued.has(targetKey)) continue;
            const { value, revision } = state.get(targetKey) ?? {
              value: undefined,
              revision: 0,
            };
            if (
              revision !== 0 &&
              !restoredFrom(value as NoteValue, restoreId, sourceId)
            )
              continue;
            read.push({ key: targetKey, expectRevision: revision });
            if (revision === 0) pendingLinks.push(idIn(target, replaced));
          }
          replaces.push(idIn(target, replaced));
          entries.push({
            key: numberKey(numberKey(REPLACED_BY, replaced) + "/", number),
            value: number,
            expectRevision: 0,
          });
        }
        entries.push({
          key,
          value: {
            text: note.text.text,
            createdAt: note.history?.createdAt ?? approval.at,
            ...(!note.history || note.history.createdAtApprox
              ? { createdAtApprox: true }
              : {}),
            changedAt: note.history?.changedAt ?? approval.at,
            textAt: note.history?.textAt ?? approval.at,
            ...(status === undefined ? {} : { status }),
            ...(note.scope === undefined ? {} : { scope: note.scope }),
            ...(note.validTo === undefined ? {} : { validTo: note.validTo }),
            ...(note.kind === undefined ? {} : { kind: note.kind }),
            ...(note.date === undefined ? {} : { date: note.date }),
            ...(note.rawTrail === undefined ? {} : { rawTrail: note.rawTrail }),
            tags: note.tags.filter((tag) => tag !== "rule"),
            links: relinked(note.links, number),
            ...(note.from === undefined ? {} : { from: qualified(note.from) }),
            ...(replaces.length ? { replaces } : {}),
            restored: {
              id: restoreId,
              sourceId,
              pending: pendingLinks,
              ...(textSource && textSource !== "memory:" + sourceId
                ? { textSource }
                : {}),
            },
            previous: [],
            // A pending revision cannot ride on a note that was never accepted.
            ...(note.proposal === undefined || status !== undefined
              ? {}
              : { proposal: restoredProposal(note.proposal, number) }),
            ...(note.rejectedProposals?.length
              ? {
                  rejectedProposals: note.rejectedProposals.map((entry) =>
                    restoredProposal(entry, number),
                  ),
                }
              : {}),
          },
          expectRevision: 0,
        });
        transferFact(
          services,
          target,
          config,
          note,
          entries.at(-1)!,
          entries,
          read,
        );
      }
      if (crossProject) {
        const addedSet = new Set(adding.map((a) => a.number));
        const moves = (link: string) =>
          addedSet.has(refInExport(link)?.number ?? 0);
        const moved = <T extends { links: readonly string[] }>(
          entry: T,
        ): T => ({
          ...entry,
          links: [
            ...new Set(
              entry.links.map((link) =>
                moves(link) ? idIn(target, refInExport(link)!.number) : link,
              ),
            ),
          ],
        });
        const waiters = new Set<number>();
        const waitRec = (n: number) => {
          const wKey = numberKey(`${restoreKey}/wait/`, n);
          const rec = state.get(wKey);
          return {
            wKey,
            rec,
            list: Array.isArray(rec?.value) ? (rec.value as number[]) : [],
          };
        };
        for (const num of addedSet) {
          const { wKey, rec, list } = waitRec(num);
          if (rec && list.length) {
            entries.push({
              key: wKey,
              value: [],
              expectRevision: rec.revision,
            });
            for (const w of list) waiters.add(w);
          }
        }
        for (const w of waiters) {
          const key = noteKey(w);
          const rec = state.get(key);
          if (!rec) continue;
          const old = rec.value as NoteValue;
          const linked = [
            old,
            ...(old.proposal ? [old.proposal] : []),
            ...(old.rejectedProposals ?? []),
          ];
          if (
            old.deleted === true ||
            !restoredFrom(old, restoreId, `${exported}note-${w}`) ||
            !linked.some(({ links }) => links.some(moves))
          ) {
            read.push({ key, expectRevision: rec.revision });
            continue;
          }
          const current = currentFact(state, rec);
          if (
            current &&
            !entries.some((entry) => entry.key === current.row.key)
          )
            entries.push({
              key: current.row.key,
              value: { ...current.fact, revision: rec.revision + 1 },
              expectRevision: current.row.revision,
            });
          entries.push({
            key,
            expectRevision: rec.revision,
            value: {
              ...moved(old),
              textRevision: old.textRevision ?? rec.revision,
              ...(old.proposal ? { proposal: moved(old.proposal) } : {}),
              ...(old.rejectedProposals
                ? { rejectedProposals: old.rejectedProposals.map(moved) }
                : {}),
            },
          });
        }
        for (const [num, set] of pendingWaits) {
          const { wKey, rec, list } = waitRec(num);
          const merged = [...new Set([...list, ...set])];
          if (merged.length > list.length)
            entries.push({
              key: wKey,
              value: merged,
              expectRevision: rec?.revision ?? 0,
            });
        }
      }
      const added = adding.length;
      const counter = readCounter(state, NOTE_COUNTER);
      if (added > 0 || counter.last < highest)
        entries.push({
          key: NOTE_COUNTER,
          value: { last: Math.max(counter.last, highest) },
          expectRevision: counter.revision,
        });
      if (entries.length > 0) state.putMany(entries, { readSet: read });
      return {
        added,
        skipped,
        conflicts,
        ...(paged ? { restoreId } : {}),
        ...(proposals === 0
          ? {}
          : {
              notice: `${proposals} owner-tagged note${proposals === 1 ? "" : "s"} restored as proposal${proposals === 1 ? "" : "s"}; accept them with memory.accept.`,
            }),
      };
    });
  },

  "memory.accept": (args: DecideArgs) => decide(args, "accept"),
  "memory.reject": (args: DecideArgs) => decide(args, "reject"),
  "memory.accept#check": (args: DecideArgs) => decide(args, "accept", true),
  "memory.reject#check": (args: DecideArgs) => decide(args, "reject", true),
  /**
   * An agent takes back a proposal that is a duplicate or no longer needed. It needs no owner
   * approval because it never serves text: the note or revision closes, stays in history with who
   * withdrew and why, and only memory.accept can ever serve anything.
   */
  "memory.withdraw": async ({
    input,
    services,
  }: {
    input: { items: { id: string; revision: number }[]; reason: string };
    services: Services;
  }) => {
    const at = new Date().toISOString();
    const withdrawn = {
      by: services.levels.caller,
      reason: input.reason,
      at,
    };
    const results: { id: string; status: string }[] = [];
    const seen = new Set<string>();
    const items = input.items.map(({ id, revision }) => ({
      requested: readRef(services.state, id),
      revision,
    }));
    for (const { requested, revision } of items) {
      const found = await sourceFor(services, requested);
      const done = (id: string, status: string) => {
        if (seen.has(id)) return;
        seen.add(id);
        results.push({ id, status });
      };
      if (unreached(found)) {
        done(requested, "not_found");
        continue;
      }
      const { source, number } = found;
      const id = idIn(source, number);
      if (seen.has(id)) continue;
      const key = noteKey(number);
      const existing = source.state.get(key);
      const old = existing && (existing.value as NoteValue);
      if (source.readOnly) done(id, "read_only");
      else if (!existing || !old || old.deleted === true) done(id, "not_found");
      else if (old.proposal === undefined && old.status !== "proposed")
        done(id, "not_proposed");
      else if (existing.revision !== revision) done(id, "conflict");
      else {
        const { proposal, ...kept } = old;
        const closed: Proposal = proposal ?? {
          text: old.text,
          ...(old.scope === undefined ? {} : { scope: old.scope }),
          ...(old.validTo === undefined ? {} : { validTo: old.validTo }),
          tags: old.tags,
          links: old.links,
          at: old.changedAt ?? old.createdAt ?? at,
        };
        const value: NoteValue = {
          ...kept,
          textRevision: old.textRevision ?? existing.revision,
          ...(proposal === undefined ? { status: "withdrawn" as const } : {}),
          rejectedProposals: [
            ...(old.rejectedProposals ?? []),
            { ...closed, withdrawn },
          ].slice(-MAX_VERSIONS),
        };
        try {
          source.state.put(key, value, { expectRevision: existing.revision });
          done(id, "withdrawn");
        } catch (error) {
          if (!conflict(error)) throw error;
          done(id, "conflict");
        }
      }
    }
    return { results };
  },
  /** What waits for the owner, in batches: similar proposals sit together and each item is ready for memory.accept. */
  "memory.proposals": async ({
    input = {},
    config = {},
    services,
  }: {
    input?: { limit?: number; skip?: number };
    config?: MemoryConfig;
    services: Services;
  }) => {
    const sources = [deviceSource(services.state)];
    const project = services.levels.inProject
      ? await ownProject(services)
      : undefined;
    if (project) sources.push(project);
    const replacements: Replacements = new Map();
    const entries: {
      cite: string;
      id: string;
      revision: number;
      kind: "note" | "revision";
      level: Level;
      scope?: string;
      tags: readonly string[];
      removedOwnerTags: string[];
      changedScope?: string | null;
      changedValidTo?: string | null;
      text: string;
      source: string;
      proposedBy: { kind: string; id: string };
      value: NoteValue;
      proposedAt: string;
    }[] = [];
    for (const source of sources) {
      let after = 0;
      for (;;) {
        const page = notePage(source, {
          after,
          limit: LIST_LIMIT,
          descending: false,
        });
        indexNotes(page, replacements);
        for (const { id, value, record } of page) {
          if (value.deleted === true) continue;
          const waiting = value.proposal;
          if (waiting === undefined && value.status !== "proposed") continue;
          const scope = waiting === undefined ? value.scope : waiting.scope;
          const changedValidTo = expiryChange(value);
          entries.push({
            cite: cite(id, value.scope),
            id,
            revision: record.revision,
            kind: waiting === undefined ? "note" : "revision",
            level: source.level,
            ...(scope === undefined ? {} : { scope }),
            tags: waiting === undefined ? value.tags : waiting.tags,
            removedOwnerTags: removedOwnerTags(
              value.tags,
              waiting?.tags ?? value.tags,
              config,
            ),
            ...(value.status === undefined &&
            waiting !== undefined &&
            waiting.scope !== value.scope
              ? { changedScope: waiting.scope ?? null }
              : {}),
            ...(changedValidTo === undefined ? {} : { changedValidTo }),
            ...(waiting === undefined
              ? { text: value.text, source: noteSourceId(value, id) }
              : proposalText(waiting, id)),
            value,
            proposedBy: {
              kind: record.updatedBy.kind,
              id: record.updatedBy.id,
            },
            proposedAt:
              waiting?.at ??
              value.changedAt ??
              value.createdAt ??
              record.updatedAt,
          });
        }
        const last = page.at(-1);
        if (page.length < LIST_LIMIT || !last) break;
        after = last.number;
      }
    }
    // Oldest first; a tie keeps the scan order (device, then project, by note number).
    entries.sort((a, b) => a.proposedAt.localeCompare(b.proposedAt));
    const groups: (typeof entries)[] = [];
    for (const entry of entries) {
      const group = groups.find(
        ([lead]) =>
          lead!.level === entry.level &&
          lead!.scope === entry.scope &&
          textMatcher(lead!.text)(entry.text) !== undefined,
      );
      if (group) group.push(entry);
      else groups.push([entry]);
    }
    const flat = groups.flat();
    const skip = input.skip ?? 0;
    const limit = Math.min(input.limit ?? PROPOSALS_DEFAULT, PROPOSALS_MAX);
    const place = new Map(flat.map((entry, index) => [entry, index]));
    const shownGroups = groups
      .map((group) =>
        group.filter((entry) => {
          const at = place.get(entry)!;
          return at >= skip && at < skip + limit;
        }),
      )
      .filter((group) => group.length > 0);
    const returned = shownGroups.reduce((sum, group) => sum + group.length, 0);
    return {
      total: flat.length,
      returned,
      ...(skip + returned < flat.length ? { next: skip + returned } : {}),
      groups: shownGroups.map((group) => ({
        items: group.map(
          ({ text, source, value, removedOwnerTags, ...entry }) => ({
            ...entry,
            ...(removedOwnerTags.length === 0 ? {} : { removedOwnerTags }),
            ...relations(replacements, { id: entry.id, value }, config),
            tags: [...entry.tags],
            text: fence(text, source, entry.proposedAt),
          }),
        ),
      })),
    };
  },

  "decision.propose": ({
    input,
    config,
    services,
  }: {
    input: {
      title: string;
      text: string;
      consequences?: string;
      premises?: readonly string[];
      assumptions?: readonly string[];
      evidence?: readonly string[];
      rejectedAlternatives?: readonly RejectedAlternative[];
      revisitTrigger?: string;
      rawTrail?: readonly string[];
      snapshot_rev?: string;
    };
    config: MemoryConfig;
    services: Services;
  }) => {
    const format = config.decisions;
    if (format?.idPattern === undefined)
      return {
        status: "format_missing" as const,
        repair:
          "Set /blocks/memory/config/decisions/idPattern to the project's record id shape (for example D-NNN). Run `forge project detect` to see the detected value under /blocks/project/detected/decisions/records.",
      };
    const { state } = services;
    return withDecisionSnapshot(services, input.snapshot_rev, (guard) => {
      const record = committed(() => {
        const prior = retrying(state).prior?.(DECISION_PREFIX);
        if (prior) return prior;
        const counter = readCounter(state, DECISION_COUNTER);
        const number = Math.max(counter.last, format.highest ?? 0) + 1;
        const id = formatId(format.idPattern as string, number);
        const value: DecisionValue = {
          id,
          number,
          title: input.title,
          text: input.text,
          ...(input.consequences === undefined
            ? {}
            : { consequences: input.consequences }),
          ...(input.premises === undefined ? {} : { premises: input.premises }),
          ...(input.assumptions === undefined
            ? {}
            : { assumptions: input.assumptions }),
          ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
          ...(input.rejectedAlternatives === undefined
            ? {}
            : { rejectedAlternatives: input.rejectedAlternatives }),
          ...(input.revisitTrigger === undefined
            ? {}
            : { revisitTrigger: input.revisitTrigger }),
          ...(input.rawTrail === undefined ? {} : { rawTrail: input.rawTrail }),
          status: "proposed",
          proposedAt: new Date().toISOString(),
        };
        if (format.path !== undefined && format.layout !== undefined) {
          const prefix = format.layout === "single-file" ? "\n## " : "# ";
          if (prefix.length + decisionText(value, "proposed").length > 262_144)
            fail(
              "INPUT_INVALID",
              "The rendered decision file exceeds the 262144-character runtime limit; shorten the reasoning fields and retry",
            );
        }
        const receiptKey = numberKey(DECISION_PREFIX, number);
        const [, record] = retrying(state).putMany(
          [
            {
              key: DECISION_COUNTER,
              value: { last: number },
              expectRevision: counter.revision,
            },
            { key: receiptKey, value, expectRevision: 0 },
            {
              key: `${DECISION_ID_PREFIX}${id}`,
              value: { number },
              expectRevision: 0,
            },
          ],
          { receiptKey, ...(guard === undefined ? {} : { guard }) },
        );
        if (!record) throw new Error("decision was not written");
        return record;
      });
      const value = decisionOf(record);
      const { id } = value;
      const rendered =
        format.path === undefined || format.layout === undefined
          ? undefined
          : format.layout === "single-file"
            ? {
                path: format.path,
                mode: "append" as const,
                content: `\n## ${decisionText(value, "proposed")}`,
              }
            : {
                path: `${format.path}/${id}-${slug(input.title)}.md`,
                mode: "create" as const,
                content: `# ${decisionText(value, "proposed")}`,
              };
      return {
        status: "proposed" as const,
        id,
        revision: record.revision,
        ...(rendered === undefined ? {} : { file: rendered }),
      };
    });
  },

  "decision.adopt": ({
    input,
    config = {},
    services,
  }: {
    input: {
      id: string;
      expectRevision?: number;
      approval?: Approval;
      snapshot_rev?: string;
    };
    config?: MemoryConfig;
    services: Services;
  }) => {
    const approval = approved(
      input.approval,
      "decision.adopt",
      config.approval?.adopt === "agent" ? undefined : "adopt",
    );
    const { state } = services;
    const match = decisionById(state, input.id);
    if (!match) return { status: "not_found" as const, id: input.id };
    const value = decisionOf(match);
    if (value.status === "adopted")
      return { status: "already_adopted" as const, id: input.id };
    if (value.status === "superseded")
      fail("INPUT_CONFLICT", `Decision ${input.id} is already superseded`);
    return withDecisionSnapshot(services, input.snapshot_rev, (guard) => {
      const record = retrying(state).put(
        match.key,
        { ...value, status: "adopted", approval },
        {
          expectRevision: input.expectRevision ?? match.revision,
          ...(guard === undefined ? {} : { guard }),
        },
      );
      return {
        status: "adopted" as const,
        id: input.id,
        revision: record.revision,
      };
    });
  },

  "decision.supersede": ({
    input,
    config = {},
    services,
  }: {
    input: {
      id: string;
      expectRevision: number;
      title: string;
      text: string;
      consequences?: string;
      approval?: Approval;
      docTargets?: string[];
      snapshot_rev?: string;
    };
    config?: MemoryConfig;
    services: Services;
  }) => {
    const targets = normalizeDocTargets(input.docTargets);
    const approval = approved(
      input.approval,
      "decision.supersede",
      config.approval?.adopt === "agent" ? undefined : "adopt",
    );
    const format = config.decisions;
    if (format?.idPattern === undefined)
      return {
        status: "format_missing" as const,
        repair: "Set /blocks/memory/config/decisions/idPattern.",
      };
    const { state } = services;
    return withDecisionSnapshot(services, input.snapshot_rev, (guard) => {
      const obligationKey = (id: string, rev: number, target: string) =>
        `${DOC_OBLIGATION_PREFIX}${id}/${numberKey("r", rev)}/${services.crypto.sha256(target)}`;
      const reply = (rec: StateRecord, predId: string, predRev: number) => {
        const value = decisionOf(rec);
        const list = value.pendingDocTargets ?? [];
        return {
          status: "superseded" as const,
          id: value.id,
          revision: rec.revision,
          predecessorId: predId,
          predecessorRevision: predRev,
          docTargets: [...list],
          obligations: list.map((target) => ({
            key: obligationKey(value.id, rec.revision, target),
            target,
            decisionId: value.id,
            decisionRevision: rec.revision,
            status: "pending" as const,
          })),
        };
      };
      return committed(() => {
        const prior = retrying(state).prior?.(DECISION_PREFIX);
        if (prior) {
          const predId = decisionOf(prior).supersedes ?? input.id;
          return reply(
            prior,
            predId,
            decisionById(state, predId)?.revision ?? input.expectRevision + 1,
          );
        }
        const match = decisionById(state, input.id);
        if (!match) fail("NOT_FOUND", `Decision ${input.id} was not found`);
        if (match.revision !== input.expectRevision)
          fail(
            "REVISION_CONFLICT",
            `Decision ${input.id} revision is ${match.revision}`,
          );
        const old = decisionOf(match);
        if (old.status !== "adopted")
          fail("INPUT_CONFLICT", `Decision ${input.id} is ${old.status}`);
        const counter = readCounter(state, DECISION_COUNTER);
        const number = Math.max(counter.last, format.highest ?? 0) + 1;
        const id = formatId(format.idPattern as string, number);
        const docTargets = [
          ...new Set([...(old.pendingDocTargets ?? []), ...targets]),
        ];
        const value: DecisionValue = {
          id,
          number,
          title: input.title,
          text: input.text,
          ...(input.consequences === undefined
            ? {}
            : { consequences: input.consequences }),
          status: "adopted",
          proposedAt: approval.at,
          approval,
          supersedes: input.id,
          ...(docTargets.length ? { pendingDocTargets: docTargets } : {}),
        };
        const receiptKey = numberKey(DECISION_PREFIX, number);
        const [, record, , predecessor] = retrying(state).putMany(
          [
            {
              key: DECISION_COUNTER,
              value: { last: number },
              expectRevision: counter.revision,
            },
            { key: receiptKey, value, expectRevision: 0 },
            {
              key: `${DECISION_ID_PREFIX}${id}`,
              value: { number },
              expectRevision: 0,
            },
            {
              key: match.key,
              value: { ...old, status: "superseded", supersededBy: id },
              expectRevision: input.expectRevision,
            },
            ...docTargets.map((target) => ({
              key: obligationKey(id, 1, target),
              value: {
                decisionId: id,
                decisionRevision: 1,
                target,
                status: "pending" as const,
                supersedes: input.id,
              },
              expectRevision: 0,
            })),
          ],
          { receiptKey, ...(guard === undefined ? {} : { guard }) },
        );
        if (!record || !predecessor)
          throw new Error("decision supersession was not written");
        return reply(record, input.id, predecessor.revision);
      });
    });
  },

  "decision.doc-sync": async ({
    input,
    services,
    signal,
    deadline,
  }: {
    input: {
      id: string;
      expectRevision: number;
      pr: number | string;
      snapshot_rev?: string;
    };
    services: Services;
    signal: AbortSignal;
    deadline: number;
  }) => {
    const proc = services.process;
    const environment = services.environment;
    if (!proc || !environment)
      fail(
        "UNAVAILABLE",
        "decision.doc-sync needs the optional process and environment slots",
      );
    const guard = await decisionSnapshotGuard(services, input.snapshot_rev);
    const ref = pullReference(input.pr, fail);
    const { state } = services;
    const match = decisionById(state, input.id);
    if (!match) fail("NOT_FOUND", `Decision ${input.id} was not found`);
    const pending = state
      .list(`${DOC_OBLIGATION_PREFIX}${input.id}/`)
      .filter((record) => obligationOf(record).status === "pending");
    const prior = state
      .list(`${DOC_RECEIPT_PREFIX}${input.id}/`)
      .filter((record) => receiptOf(record).pr.number === ref.number);
    const rows = (records: readonly StateRecord[]) =>
      records.map((record) => {
        const { target, pr } = receiptOf(record);
        return {
          key: record.key,
          target,
          number: pr.number,
          url: pr.url,
          mergeCommit: pr.mergeCommit,
          mergedAt: pr.mergedAt,
        };
      });
    const open = () => pending.map((record) => obligationOf(record).target);
    if (match.revision !== input.expectRevision) {
      if (prior.length > 0)
        return {
          status: "replayed" as const,
          id: input.id,
          revision: match.revision,
          cleared: [],
          receipts: rows(prior),
          stillOpen: open(),
        };
      fail(
        "REVISION_CONFLICT",
        `Decision ${input.id} revision is ${match.revision}`,
      );
    }
    const value = decisionOf(match);
    if (value.status !== "adopted")
      fail(
        "INPUT_CONFLICT",
        `Decision ${input.id} is ${value.status}; pending doc-sync moved to its successor`,
      );
    if (pending.length === 0)
      return {
        status: prior.length > 0 ? "replayed" : "none",
        id: input.id,
        revision: match.revision,
        cleared: [],
        receipts: rows(prior),
        stillOpen: [],
      };
    const { evidence, files } = await verifyMergedPr({
      process: proc,
      environment,
      ref,
      signal,
      deadline,
      fail,
    });
    const mergedAt = Date.parse(evidence.mergedAt);
    if (
      !(
        mergedAt >
        Math.max(...pending.map((record) => Date.parse(record.updatedAt)))
      )
    )
      fail(
        "PR_NOT_MERGED",
        `PR #${ref.number} merged before decision ${input.id} was recorded`,
      );
    const paths = new Set(
      files
        .filter((file) => CLEARING_STATUSES.has(file.status))
        .map((file) => normalizedChangedPath(file.filename))
        .filter((path): path is string => path !== undefined),
    );
    const written = pending
      .filter((record) => paths.has(obligationOf(record).target))
      .map((record) => ({
        record,
        obligation: obligationOf(record),
        receipt: record.key.replace(DOC_OBLIGATION_PREFIX, DOC_RECEIPT_PREFIX),
      }));
    if (written.length === 0)
      return {
        status: "open" as const,
        id: input.id,
        revision: match.revision,
        pr: evidence,
        cleared: [],
        receipts: rows(prior),
        stillOpen: open(),
      };
    const hit = new Set(written.map(({ obligation }) => obligation.target));
    const { pendingDocTargets: _dropped, ...rest } = value;
    const remaining = (value.pendingDocTargets ?? []).filter(
      (target) => !hit.has(target),
    );
    const records = attemptedOnce(
      "REVISION_CONFLICT",
      `Decision ${input.id} or its doc-sync obligations changed while the PR was verified; nothing was cleared`,
      () =>
        retrying(state).putMany(
          [
            {
              key: match.key,
              value: {
                ...rest,
                ...(remaining.length ? { pendingDocTargets: remaining } : {}),
              },
              expectRevision: match.revision,
            },
            ...written.flatMap(({ record, obligation, receipt }) => [
              {
                key: record.key,
                value: { ...obligation, status: "cleared" as const, receipt },
                expectRevision: record.revision,
              },
              {
                key: receipt,
                value: {
                  decisionId: obligation.decisionId,
                  decisionRevision: obligation.decisionRevision,
                  target: obligation.target,
                  pr: evidence,
                  obligation: record.key,
                },
                expectRevision: 0,
              },
            ]),
          ],
          guard === undefined ? undefined : { guard },
        ),
    );
    return {
      status: "cleared" as const,
      id: input.id,
      revision: records[0]?.revision ?? match.revision,
      pr: evidence,
      cleared: written.map(({ record, obligation, receipt }) => ({
        target: obligation.target,
        obligation: record.key,
        receipt,
      })),
      receipts: [
        ...rows(prior),
        ...written.map(({ obligation, receipt }) => ({
          key: receipt,
          target: obligation.target,
          number: ref.number,
          url: evidence.url,
          mergeCommit: evidence.mergeCommit,
          mergedAt: evidence.mergedAt,
        })),
      ],
      stillOpen: pending
        .filter((record) => !hit.has(obligationOf(record).target))
        .map((record) => obligationOf(record).target),
    };
  },

  "decision.show": ({
    input,
    services,
  }: {
    input: { id: string };
    services: Services;
  }) => {
    const record = decisionById(services.state, input.id);
    if (!record) return fail("NOT_FOUND", "Decision was not found");
    const { id, text, consequences } = decisionOf(record);
    const fenced = (value: string) =>
      fence(value, `decision:${id}`, record.updatedAt);
    return {
      ...decisionRow(services.state, record),
      text: fenced(text),
      ...(consequences === undefined
        ? {}
        : { consequences: fenced(consequences) }),
    };
  },

  "decision.list": ({
    input,
    services,
  }: {
    input: { status?: "proposed" | "adopted" | "superseded"; after?: number };
    services: Services;
  }) => {
    // Read one page after the cursor; the status filter runs on what was read.
    const records = services.state.listRange({
      from: numberKey(DECISION_PREFIX, (input.after ?? 0) + 1),
      to: DECISION_END,
      limit: LIST_LIMIT + 1,
    });
    const decisions: Record<string, unknown>[] = [];
    let bytes = 64;
    let truncated = records.length > LIST_LIMIT;
    let examined: number | undefined;
    for (const record of records) {
      examined = decisionOf(record).number;
      if (
        input.status !== undefined &&
        decisionOf(record).status !== input.status
      )
        continue;
      if (decisions.length >= LIST_LIMIT) {
        truncated = true;
        break;
      }
      const entry = decisionRow(services.state, record);
      const size = serializedBytes(entry) + 1;
      if (decisions.length > 0 && bytes + size > LIST_BYTES) {
        truncated = true;
        break;
      }
      decisions.push(entry);
      bytes += size;
    }
    const lastIncluded = decisions.at(-1);
    return {
      truncated,
      ...(truncated
        ? {
            next:
              lastIncluded === undefined
                ? examined
                : (lastIncluded.number as number),
          }
        : {}),
      decisions,
    };
  },
  "memory.diff": (args: Parameters<typeof memoryDiff>[0]) =>
    memoryDiff(args, historyDeps),
  "memory.blame": (args: Parameters<typeof memoryBlame>[0]) =>
    memoryBlame(args, historyDeps),
};

const historyDeps: import("./history.ts").HistoryDeps = {
  searchWindow: SEARCH_WINDOW,
  listBytes: LIST_BYTES,
  notesDefault: NOTES_DEFAULT,
  deviceSource,
  ownProject: (services) => ownProject(services as Services),
  requireProject: (services) => requireProject(services as Services),
  notePage: (source, options) => notePage(source, options),
  readReplacements: (source, notes) =>
    readReplacements(source, notes as readonly Note[]),
  replacers: (index, note, config) =>
    replacers(index as Replacements, note as Target, config as MemoryConfig),
  serializedBytes,
  fail,
  sourceFor: (services, id) => sourceFor(services as Services, id),
  followMoved: (services, source, record, project) =>
    followMoved(services as Services, source, record, project),
  noteKey,
  label: (source) => label(source),
  fence: (text, source, at) => fence(text, source, at),
  proposal: (value, id) => shownProposal(value as Proposal, id),
  audit: (approval, source) => audit(approval as NoteValue["approval"], source),
  readRef,
  cite,
  qualifiedLinks,
  canonical,
};
