import type { HostedRecordFamily } from "../contract/hosted-records.ts";
import type { McpTool } from "../contract/mcp-annotations.ts";
export interface BlockOperation {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly readOnly: boolean;
}

export interface BlockManifest {
  readonly id: string;
  readonly version: string;
  readonly operations: readonly BlockOperation[];
  readonly digest: string;
}

export interface BlockValue extends BlockManifest {
  readonly registeredAt: string;
  readonly updatedAt: string;
}

export type BlockWrite = { readonly key: string; readonly value: BlockValue };

export type BlockSlot = BlockValue;

export interface CustomBlockTarget {
  readonly id: string;
  readonly version: string;
  readonly operation: string;
}

type EventData = Record<string, unknown>;
type Changes<W> = { events: EventData[]; writes: W[]; result: unknown };
export interface BlockFamily extends HostedRecordFamily {
  readonly sharedCommands: readonly string[];
  actions: {
    "cloud.block-register": {
      validate(input: unknown): BlockManifest | undefined;
      id(id: string, version: string): string;
      effect(input: BlockManifest, time: number): Changes<BlockWrite>;
      event(
        event: EventData,
      ): { manifest: BlockManifest; registeredAt: string } | undefined;
      outcomeValid(value: unknown): boolean;
    };
  };
  idValid(value: unknown): value is string;
  versionValid(value: unknown): value is string;
  compareVersions(a: string, b: string): number;
  result(value: BlockValue, status: "exists"): unknown;
  customTools(
    blocks: readonly (BlockValue & { latest?: boolean })[],
    reserved: ReadonlySet<string>,
  ): { tools: McpTool[]; targets: ReadonlyMap<string, CustomBlockTarget> };
}
export type MemoryKind = "note" | "brainstorm";

export interface RejectedAlternative {
  readonly alternative: string;
  readonly reason: string;
}

export interface NoteInput {
  readonly kind: MemoryKind;
  readonly text: string;
  readonly date?: string;
  readonly scope?: string;
  readonly tags: readonly string[];
  readonly links: readonly string[];
  readonly rawTrail?: readonly string[];
}

export interface DecisionInput {
  readonly title: string;
  readonly text: string;
  readonly consequences?: string;
  readonly premises?: readonly string[];
  readonly assumptions?: readonly string[];
  readonly evidence?: readonly string[];
  readonly rejectedAlternatives?: readonly RejectedAlternative[];
  readonly revisitTrigger?: string;
  readonly rawTrail?: readonly string[];
}

export interface NoteValue extends NoteInput {
  readonly id: string;
  readonly proposedForget?: true;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface DecisionValue extends DecisionInput {
  readonly id: string;
  readonly number: number;
  readonly revision?: number;
  readonly status: "proposed" | "adopted";
  readonly proposedAt: string;
  readonly updatedAt: string;
}

export type MemorySlot = NoteValue | DecisionValue | { readonly floor: number };

export type MemoryWrite = {
  readonly key: string;
  readonly value: MemorySlot;
};

type Numbered = { number: number; time: number };
type Entry<K, I> = { kind: K; number: number; slotKey: string; fields: I };
type Proposal = { id: string; withdraw: boolean };
type Creation<K, I> = {
  effect(input: I & Numbered): Changes<MemoryWrite>;
  event(data: EventData, time: number): Entry<K, I> | undefined;
  outcomeValid(value: unknown): boolean;
};
export interface MemoryFamily extends HostedRecordFamily {
  validRelayedApproval(value: unknown): boolean;
  actions: {
    "memory.add": Creation<"note", NoteInput> & {
      validate(input: unknown, time: number): NoteInput | undefined;
      id(value: unknown): string | undefined;
      scope: RegExp;
      tag: RegExp;
    };
    "decision.propose": Creation<"decision", DecisionInput> & {
      validate(input: unknown): DecisionInput | undefined;
      id(number: number): string;
      number(id: unknown): number | undefined;
      revision(value: { readonly revision?: number }): number;
    };
    "memory.propose-forget": {
      validate(input: unknown): Proposal | undefined;
      id(value: unknown): string | undefined;
      effect(
        input: Proposal & { time: number; existing: NoteValue | undefined },
      ): Changes<MemoryWrite>;
      event(data: EventData): Proposal | undefined;
      outcomeValid(value: unknown): boolean;
    };
  };
}

import type {
  TrackerItem,
  LeaseGrant,
  CommentOutput,
  CreateItemInput,
  UpdateItemInput,
} from "../../src/generated/types.ts";
type LeaseInput = (input: unknown) => { id: string; ttlMs: number } | undefined;
import type {
  FailureEnvelope,
  SuccessEnvelope,
} from "../../src/generated/types.ts";
export type LaneScope = Readonly<{ id: string } | { all: true }>;
export interface LaneControlGlobal {
  readonly version: 1;
  readonly incarnation: string;
  readonly epoch: number;
  readonly resumeAllEpoch: number;
  readonly stopAll: string | null;
}
export interface LaneControlIssue {
  readonly version: 1;
  readonly incarnation: string;
  readonly id: string;
  readonly epoch: number;
  readonly stoppedAt: string | null;
}
export interface LaneControl {
  readonly incarnation: string;
  readonly epoch: number;
  readonly stopped: boolean;
  readonly scope?: "all" | "issue";
  readonly since?: string;
}
export interface LaneControlCandidate {
  readonly global: LaneControlGlobal;
  readonly issue?: LaneControlIssue;
}
type LaneResult<T> =
  FailureEnvelope | (SuccessEnvelope & { readonly result: T });
import type { UntrustedContent } from "../../src/generated/types.ts";
export type PreflightDecisionInput = {
  id: string;
  revision: number;
  status: "adopted";
  title: string;
  summary: string;
  updatedAt: string;
};
type Packet = {
  project: string;
  incarnation: string;
  visibility: string;
  snapshot_rev: string;
  decisions: readonly { id: string; title: UntrustedContent }[];
  notes: readonly { id: string; text: UntrustedContent }[];
  priorities: readonly {
    id: string;
    priority: number;
    title: UntrustedContent;
  }[];
  doc_drift: readonly unknown[];
  mandatoryRules: readonly string[];
  reorient: boolean;
  omissions: readonly {
    section: string;
    count: number;
    reason: string;
    bytes: number;
  }[];
  pack: string;
};
export interface WorkFamily extends HostedRecordFamily {
  deliveryValid(value: unknown): boolean;
  labelsValid(value: unknown): boolean;
  refusals: {
    known(id: unknown): boolean;
    checked(id: unknown, code: string, op: string): string | undefined;
    unsupported: Record<
      | "lane.stop_unsupported"
      | "lane.dispatch_unsupported"
      | "lane.resume_unsupported",
      string
    >;
    reopen: string;
    files: { paths: string; size: string; filesAt: string };
  };
  sync: {
    fields: readonly string[];
    digest(value: unknown, prefix: string): string;
    merge(
      previous: object | undefined,
      patch: object,
      prefix: string,
    ): { value: EventData; digest: string };
    project(value: unknown, prefix: string): EventData;
    recordDigest(value: unknown, prefix: string): string;
  };

  evidence: {
    valid(value: unknown): boolean;
    id(prefix: string, issueId: string, outcomeId: string): string;
  };
  snapshot(
    incarnation: string,
    rows: readonly PreflightDecisionInput[],
  ): { snapshotRev: string; activeDecisionIds: readonly string[] };
  pack(
    project: string,
    incarnation: string,
    rows: {
      decisionRows: unknown[];
      noteRows: unknown[];
      issueRows: unknown[];
    },
  ):
    | { ok: true; packet: Packet }
    | { ok: false; refusal: { code: string; message: string } };

  lanes: {
    read(
      global: unknown,
      issue: unknown,
      scope?: unknown,
    ): LaneResult<LaneControl>;
    transition(
      global: unknown,
      issue: unknown,
      command: unknown,
      context: unknown,
      authorization?: unknown,
    ): LaneResult<{ candidate: LaneControlCandidate }>;
    inputValid(op: string, value: unknown): boolean;
    resultValid(
      kind: "control" | "resume" | "approval" | "dispatch",
      value: unknown,
    ): boolean;
  };
  preflight: McpTool;
  slotValid(
    key: string,
    value: unknown,
  ): value is EventData & { dependsOn: string[] };
  shownId(stored: string, prefix: string): string;
  storedId(id: string): { prefix: string; id: string } | undefined;
  leases: {
    exclusive: LeaseInput;
    timed: LeaseInput;
    readSet(
      key: string,
      revision: number,
      dependencies: readonly (readonly [
        string,
        { revision: number } | undefined,
      ])[],
    ): { key: string; expectRevision: number }[];
    release: LeaseInput;
    grant(
      id: string,
      lease: Pick<LeaseGrant, "generation" | "expiresAt">,
    ): LeaseGrant | undefined;
    replayId(id: string): string;
  };
  recordsValid(value: unknown): boolean;
  writes: {
    create(input: unknown): CreateItemInput | string | undefined;
    update(input: unknown): UpdateItemInput | string | undefined;
    fileError(value: object): string | undefined;
    depValid(value: unknown): boolean;
    linkValid(value: unknown): boolean;
    urlValid(url: string): boolean;
    recordValid(value: unknown): boolean;
    commentValid(value: unknown): boolean;
    createValue(
      fields: CreateItemInput,
      number: number,
      prefix: string,
      now: number,
    ): object;
    closeValue(
      previous: object,
      receipt: string | undefined,
      withoutReceipt: string | undefined,
      reason: string | undefined,
    ): object;
    commentResult(
      id: string,
      prefix: string,
      commentId: string,
      generation: number | undefined,
    ): CommentOutput | undefined;
  };

  prefixValid(value: unknown): boolean;
  validateClose(value: unknown): readonly unknown[];
  refValid(value: unknown): boolean;
  project(
    record: EventData,
    value: EventData & { dependsOn: string[] },
    id: string,
    prefix: string,
    lease: unknown,
  ): TrackerItem | undefined;
  listValid(value: unknown): boolean;
  commentsValid(value: unknown): boolean;
  commentsResultValid(value: unknown): boolean;
}
