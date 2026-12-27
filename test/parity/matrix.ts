import { expect } from "bun:test";
import type { Actor, Group, Input } from "./surfaces.ts";

type Expected =
  | { readonly code: string; readonly message?: string }
  | { readonly result: Readonly<Record<string, unknown>> }
  | { readonly includes: object };

interface Difference {
  readonly reason: string;
  readonly add?: Input;
  readonly extra?: readonly string[];
  readonly expect?: Expected;
}

export interface Step {
  readonly name: string;
  readonly op: string;
  readonly input: Input;
  readonly as?: Actor;
  readonly afterHours?: number;
  readonly expect: Expected;
  readonly differs?: Partial<Record<Group, Difference>>;
}

const issue = (fields: object) => ({
  dependsOn: [],
  id: "a-1",
  labels: ["x"],
  body: "b",
  status: "open",
  ...fields,
});

const lease = (generation: number) => ({ generation, subject: "issue:work-1" });

const unusableGeneration: Difference = {
  reason: "A hosted caller always names its lease",
  expect: { code: "CONTEXT_MISSING" },
};

const onceIssue = {
  dependsOn: [],
  id: "a-4",
  labels: [],
  status: "open",
  title: "Once",
  revision: 1,
};

const shownNote = { id: "note-1", tags: ["fact"], text: "hello world" };

export const NOTE = "<the added note>";

export const MATRIX: readonly Step[] = [
  {
    name: "create an issue",
    op: "issue.create",
    input: { title: "Alpha", body: "b", labels: ["x"] },
    expect: { result: issue({ title: "Alpha", revision: 1 }) },
  },
  {
    name: "show the issue",
    op: "issue.show",
    input: { id: "a-1" },
    expect: { result: issue({ title: "Alpha", revision: 1 }) },
    differs: {
      hosted: { reason: "Hosted show embeds comments", extra: ["comments"] },
    },
  },
  {
    name: "list issues",
    op: "issue.list",
    input: {},
    expect: {
      result: {
        items: [issue({ title: "Alpha", revision: 1 })],
        truncated: false,
      },
    },
  },
  {
    name: "show an unknown issue",
    op: "issue.show",
    input: { id: "a-99" },
    expect: { code: "NOT_FOUND", message: "Issue a-99 was not found" },
  },
  {
    name: "comment on an unknown issue",
    op: "issue.comment",
    input: { id: "A-99", body: "missing" },
    expect: { code: "NOT_FOUND", message: "Issue A-99 was not found" },
  },
  {
    name: "create without a title",
    op: "issue.create",
    input: {},
    expect: { code: "INPUT_INVALID" },
  },
  {
    name: "create with a wrong title type",
    op: "issue.create",
    input: { title: 3 },
    expect: { code: "INPUT_INVALID" },
  },
  {
    name: "show with an unknown field",
    op: "issue.show",
    input: { id: "a-1", bogus: 1 },
    expect: { code: "INPUT_INVALID" },
  },
  {
    name: "comment on the issue",
    op: "issue.comment",
    input: { id: "a-1", body: "note" },
    expect: { result: { id: "a-1", commentId: "comment:work-1:1" } },
  },
  {
    name: "update without a claim",
    op: "issue.update",
    input: { id: "a-1", expectRevision: 1, title: "Alpha 2" },
    expect: { code: "CONTEXT_MISSING" },
  },
  {
    name: "claim the issue",
    op: "issue.claim",
    input: { id: "a-1", ttlSeconds: 600 },
    expect: { result: { id: "a-1", generation: 1 } },
  },
  {
    name: "update at the current revision",
    op: "issue.update",
    input: { id: "a-1", expectRevision: 1, title: "Alpha 2" },
    expect: {
      result: issue({ title: "Alpha 2", revision: 2, lease: lease(1) }),
    },
  },
  {
    name: "update at an old revision",
    op: "issue.update",
    input: { id: "a-1", expectRevision: 1, title: "Lost" },
    expect: {
      code: "REVISION_CONFLICT",
      message: "Expected revision 1; current revision is 2",
    },
  },
  {
    name: "claim a held issue from another session",
    op: "issue.claim",
    input: { id: "a-1" },
    as: "second",
    expect: { code: "LEASE_HELD" },
  },
  {
    name: "release another session's claim",
    op: "issue.release",
    input: { id: "a-1", leaseGeneration: 1 },
    as: "second",
    expect: { code: "LEASE_NOT_HELD" },
  },
  {
    name: "orient on the claimed issue",
    op: "issue.orient",
    input: { id: "a-1" },
    expect: {
      includes: {
        id: "a-1",
        pack: expect.stringMatching(
          /^# a-1: Alpha 2\n\n- Status: open\n- Labels: x\n- Depends on: none\n- Claim: .+, expires /,
        ) as unknown,
      },
    },
  },
  {
    name: "release with a malformed generation",
    op: "issue.release",
    input: { id: "a-1", leaseGeneration: 0 },
    expect: { code: "INPUT_INVALID" },
    differs: { hosted: unusableGeneration },
  },
  {
    name: "release with a generation past the safe integers",
    op: "issue.release",
    input: { id: "a-1", leaseGeneration: 2 ** 53 },
    expect: { code: "INPUT_INVALID" },
    differs: { hosted: unusableGeneration },
  },
  {
    name: "release without naming the lease",
    op: "issue.release",
    input: { id: "a-1" },
    expect: { result: { id: "a-1" } },
    differs: {
      hosted: {
        reason: "A hosted caller has no session store, so it names its lease",
        add: { leaseGeneration: 1 },
      },
    },
  },
  {
    name: "claim again from another session",
    op: "issue.claim",
    input: { id: "a-1", ttlSeconds: 600 },
    as: "second",
    expect: { result: { id: "a-1", generation: 2 } },
  },
  {
    name: "close with a stale lease",
    op: "issue.close",
    input: { id: "a-1", withoutReceipt: "done", leaseGeneration: 1 },
    expect: { code: "LEASE_STALE" },
  },
  {
    name: "close with the current lease",
    op: "issue.close",
    input: { id: "a-1", withoutReceipt: "done", leaseGeneration: 2 },
    as: "second",
    expect: {
      result: issue({
        title: "Alpha 2",
        revision: 3,
        status: "closed",
        withoutReceipt: "done",
        lease: lease(2),
      }),
    },
  },
  {
    name: "claim a closed issue",
    op: "issue.claim",
    input: { id: "a-1" },
    expect: {
      code: "INPUT_CONFLICT",
      message: "Closed issues cannot be claimed",
    },
  },
  {
    name: "add a note",
    op: "memory.add",
    input: { text: "hello world", level: "project", tags: ["fact"] },
    expect: { includes: { id: "note-1" } },
  },
  {
    name: "add a note without text",
    op: "memory.add",
    input: {},
    expect: { code: "INPUT_INVALID" },
  },
  {
    name: "search notes",
    op: "memory.search",
    input: { query: "hello" },
    expect: {
      includes: { hits: [{ id: "note-1", tags: ["fact"] }], truncated: false },
    },
  },
  {
    name: "show a note",
    op: "memory.show",
    input: { id: NOTE },
    expect: { includes: shownNote },
    differs: {
      local: {
        reason: "Local show reports whether the note was found beside it",
        expect: { includes: { status: "found", note: shownNote } },
      },
    },
  },
  {
    name: "show a malformed note id",
    op: "memory.show",
    input: { id: "nope" },
    expect: { code: "INPUT_INVALID" },
  },
  {
    name: "propose forgetting a note",
    op: "memory.propose-forget",
    input: { id: NOTE },
    expect: { includes: { id: "note-1", status: "proposed" } },
  },
  {
    name: "add a note with an intent_id",
    op: "memory.add",
    input: { text: "kept once", level: "project", intent_id: "note-1" },
    expect: { includes: { id: "note-2" } },
  },
  {
    name: "replay the intent_id of a note",
    op: "memory.add",
    input: { text: "kept once", level: "project", intent_id: "note-1" },
    expect: { includes: { id: "note-2" } },
  },
  {
    name: "reuse the intent_id of a note with other text",
    op: "memory.add",
    input: { text: "something else", level: "project", intent_id: "note-1" },
    expect: { code: "INPUT_CONFLICT" },
  },
  {
    name: "add a note without a level",
    op: "memory.add",
    input: { text: "second note" },
    expect: { includes: { id: "note-3" } },
    differs: {
      local: {
        reason:
          "Local memory has a device level as well, so the caller picks one",
        expect: { code: "LEVEL_REQUIRED" },
      },
    },
  },
  {
    name: "add a note at the device level",
    op: "memory.add",
    input: { text: "device note", level: "device" },
    expect: { includes: { id: "device/note-1" } },
    differs: {
      hosted: {
        reason: "Hosted memory belongs to one project",
        expect: {
          code: "INPUT_INVALID",
          message:
            "Cloud memory belongs to the project, so level can only be project",
        },
      },
    },
  },
  {
    name: "list notes a page at a time",
    op: "memory.list",
    input: { tag: "fact", limit: 1 },
    expect: {
      includes: {
        notes: [{ id: "note-1", tags: ["fact"], text: "hello world" }],
        truncated: false,
      },
    },
  },
  {
    name: "list notes after a cursor",
    op: "memory.list",
    input: { after: "n:1" },
    expect: { result: { notes: [], truncated: false } },
  },
  {
    name: "list notes after a malformed cursor",
    op: "memory.list",
    input: { after: "1" },
    expect: { code: "INPUT_INVALID" },
  },
  {
    name: "propose a decision",
    op: "decision.propose",
    input: { title: "T", text: "why", intent_id: "decision-1" },
    expect: { includes: { id: "ADR-001", revision: 1, status: "proposed" } },
  },
  {
    name: "replay the intent_id of a decision",
    op: "decision.propose",
    input: { title: "T", text: "why", intent_id: "decision-1" },
    expect: { includes: { id: "ADR-001", revision: 1, status: "proposed" } },
  },
  {
    name: "show a decision",
    op: "decision.show",
    input: { id: "ADR-001" },
    expect: {
      includes: {
        id: "ADR-001",
        number: 1,
        revision: 1,
        status: "proposed",
        title: "T",
        text: "why",
      },
    },
  },
  {
    name: "show an unknown decision",
    op: "decision.show",
    input: { id: "ADR-099" },
    expect: { code: "NOT_FOUND" },
  },
  {
    name: "list decisions",
    op: "decision.list",
    input: {},
    expect: {
      includes: {
        decisions: [
          {
            id: "ADR-001",
            number: 1,
            revision: 1,
            status: "proposed",
            title: "T",
          },
        ],
        truncated: false,
      },
    },
  },
  {
    name: "create with a missing dependency",
    op: "issue.create",
    input: { title: "Beta", dependsOn: ["a-99"] },
    expect: { code: "NOT_FOUND", message: "Issue a-99 was not found" },
  },
  {
    name: "create under a missing parent",
    op: "issue.create",
    input: { title: "Beta", parent: "a-99" },
    expect: { code: "NOT_FOUND", message: "Issue a-99 was not found" },
  },
  {
    name: "create with a dependency and a parent",
    op: "issue.create",
    input: { title: "Beta", dependsOn: ["a-1"], parent: "a-1" },
    expect: {
      result: {
        dependsOn: ["a-1"],
        parent: "a-1",
        id: "a-2",
        labels: [],
        status: "open",
        title: "Beta",
        revision: 1,
      },
    },
  },
  {
    name: "create behind open work",
    op: "issue.create",
    input: { title: "Gamma", dependsOn: ["a-2"] },
    expect: { includes: { id: "a-3", dependsOn: ["a-2"] } },
  },
  {
    name: "claim an issue behind open work",
    op: "issue.claim",
    input: { id: "a-3" },
    expect: { code: "CLAIM_BLOCKED" },
  },
  {
    name: "create with an intent_id",
    op: "issue.create",
    input: { title: "Once", intent_id: "retry-1" },
    expect: { result: onceIssue },
  },
  {
    name: "replay the same intent_id",
    op: "issue.create",
    input: { title: "Once", intent_id: "retry-1" },
    expect: { result: onceIssue },
  },
  {
    name: "reuse the intent_id with other arguments",
    op: "issue.create",
    input: { title: "Twice", intent_id: "retry-1" },
    expect: { code: "INPUT_CONFLICT" },
  },
  {
    name: "reuse the intent_id of a create for a comment",
    op: "issue.comment",
    input: { id: "a-4", body: "Seen", intent_id: "retry-1" },
    expect: { includes: { id: "a-4" } },
  },
  {
    name: "send a malformed intent_id",
    op: "issue.create",
    input: { title: "Once", intent_id: "-" },
    expect: { code: "INPUT_INVALID" },
  },
  {
    name: "replay the intent_id after it expired",
    op: "issue.create",
    input: { title: "Once", intent_id: "retry-1" },
    afterHours: 25,
    expect: {
      code: "INPUT_CONFLICT",
      message:
        "intent_id was first used more than 24 hours ago, so its result can no longer be replayed and nothing was written; check whether the earlier write happened, then send a new intent_id if it is still needed",
    },
    differs: {
      local: {
        reason: "The local process keeps real time, so the key is still live",
        expect: { result: onceIssue },
      },
    },
  },
];

export const HUMAN_REMOTE = [
  "restore",
  "dump",
  "status",
  "provision",
  "revoke",
  "hold",
];

export const ONLY: Readonly<
  Record<Group, readonly { reason: string; tools: readonly string[] }[]>
> = {
  hosted: [
    {
      reason: "Routes a caller between hosted projects",
      tools: ["list_projects"],
    },
    {
      reason: "Manages the hosted block registry",
      tools: ["block_register", "block_list", "block_show"],
    },
    {
      reason: "Issue HEAD is stored by the hosted authority",
      tools: ["head_write", "orient_and_claim"],
    },
    {
      reason: "Reads the hosted project's preflight packet under its own name",
      tools: ["project_preflight"],
    },
    { reason: "Sends hosted feedback", tools: ["submit_feedback"] },
  ],
  local: [
    {
      reason: "Issue planning and history that hosted MCP does not offer yet",
      tools: [
        "issue_blocked",
        "issue_board",
        "issue_call",
        "issue_checkpoint",
        "issue_comments",
        "issue_dep",
        "issue_events",
        "issue_lint",
        "issue_preflight",
        "issue_ready",
        "issue_renew",
        "issue_resume",
        "issue_stale",
        "issue_tree",
        "issue_why",
      ],
    },
    {
      reason: "Links between projects on this device",
      tools: [
        "issue_invite",
        "issue_join",
        "issue_leave",
        "issue_link",
        "issue_links",
      ],
    },
    {
      reason: "Review and upkeep of notes and decisions stored on this device",
      tools: [
        "decision_adopt",
        "decision_doc-sync",
        "decision_supersede",
        "memory_accept",
        "memory_attach",
        "memory_blame",
        "memory_diff",
        "memory_projects",
        "memory_export",
        "memory_forget",
        "memory_move",
        "memory_proposals",
        "memory_reject",
        "memory_restore",
        "memory_rules",
        "memory_scope",
        "memory_withdraw",
      ],
    },
    {
      reason: "Writes a starter block into the local project folder",
      tools: ["block_new"],
    },
    {
      reason: "Reports about this installation",
      tools: ["report_create"],
    },
    { reason: "Reads local project files", tools: ["project_status"] },
    {
      reason: "Discovers and installs blocks and skills in this checkout",
      tools: [
        "block_add",
        "block_check",
        "catalog_call",
        "catalog_describe",
        "catalog_list",
        "catalog_search",
        "skills_sync",
      ],
    },
  ],
};
export const HUMAN_OWNER = ["key-init", "key-revoke", "approve", "enforce"];
