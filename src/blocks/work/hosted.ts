import type { WorkFamily } from "../../hosted/families.ts";
import { SchemaRegistry, validateWithSchema } from "../../contract/schema.ts";
import { SCHEMA_DOCUMENTS } from "../../generated/schemas.ts";
import * as validate from "../../generated/validators.ts";
import type { CreateItemInput } from "../../generated/types.ts";
import {
  normalizeFileDeclarations,
  overFileDeclarationBudget,
  FILE_DECLARATION_REFUSALS,
} from "./file-declarations.ts";
import config from "./schemas/config.json" with { type: "json" };
import CloseInput from "./schemas/CloseInput.json" with { type: "json" };
import ListItemsInput from "./schemas/ListItemsInput.json" with { type: "json" };
import CommentsInput from "./schemas/comments.input.json" with { type: "json" };
import CommentsOutput from "./schemas/comments.output.json" with { type: "json" };
import Records from "./schemas/records.json" with { type: "json" };
import LinkInput from "./schemas/link.json" with { type: "json" };
import DepInput from "./schemas/dep.json" with { type: "json" };
const validRoot = (root: Record<string, unknown>) => {
  const registry = new SchemaRegistry([...SCHEMA_DOCUMENTS, root]);
  return (value: unknown) => registry.validate("#", value).length === 0;
};
const { leaseGeneration: _context, ...properties } = CloseInput.properties;
const closeSchema = { ...CloseInput, properties };
function normalized<T extends object>(fields: T, create = false) {
  const result = normalizeFileDeclarations(
    fields,
    create ? ["expectedFiles"] : undefined,
  );
  return result.ok ? { ...fields, ...result.patch } : result.message;
}
import { defineHostedFamily } from "../../contract/hosted-records.ts";
import { storedIssues } from "../../hosted/issues.ts";
import {
  MCP_TOOLS,
  PROJECT_PREFLIGHT_TOOL,
  operations,
} from "./hosted-tools.ts";
import ClaimInput from "./schemas/claim.input.json" with { type: "json" };
const validClaim = validRoot(ClaimInput);
function leaseInput(input: unknown) {
  const checked = validate.validateClaimInput(input);
  if (!checked.ok) return undefined;
  const { id, ttlSeconds = 3600 } = checked.value;
  return { id, ttlMs: ttlSeconds * 1000 };
}
const EXPOSED: readonly string[] = [
  "issue.show",
  "issue.orient",
  "issue.comments",
  "issue.links",
  "issue.list",
  "issue.preflight",
  "issue.ready",
  "issue.blocked",
  "issue.stale",
  "lane.control",
  "lane.stop",
  "lane.resume",
  "lane.dispatch",
  "cloud.head-write",
  "cloud.head-show",
];
import manifest from "./forge.block.json" with { type: "json" };
import ControlInput from "./schemas/lane-control.input.json" with { type: "json" };
import ControlOutput from "./schemas/lane-control.output.json" with { type: "json" };
import StopInput from "./schemas/lane-stop.input.json" with { type: "json" };
import ResumeInput from "./schemas/lane-resume.input.json" with { type: "json" };
import ResumeOutput from "./schemas/lane-resume.output.json" with { type: "json" };
import { readLaneControl, transitionLaneControl } from "./lane-control.ts";
import Input from "./schemas/lane-dispatch.input.json" with { type: "json" };
import Output from "./schemas/lane-dispatch.output.json" with { type: "json" };
const control = manifest.operations["lane.control"];
const stop = manifest.operations["lane.stop"];
if (
  control.input !== "schemas/lane-control.input.json" ||
  control.output !== "schemas/lane-control.output.json" ||
  stop.input !== "schemas/lane-stop.input.json" ||
  stop.output !== "schemas/lane-stop.output.json"
)
  throw new Error("Lane control schemas changed");

import { packProjectPreflight } from "./project-preflight.ts";
import {
  activeOrderedDecisions,
  computeSnapshotRev,
  type PreflightDecisionInput,
} from "./project-preflight-rev.ts";
import { preflightRows } from "./project-preflight-rows.ts";
import { storedEvidence } from "../../hosted/evidence.ts";
import { isCloudDeliveryPolicy } from "./cloud-delivery-policy.ts";
import {
  checkedCloudRefusalReason,
  laneRefusalMessages,
  REOPEN_DISABLED,
  isCloudRefusalReasonId,
} from "./cloud-refusal.ts";
import {
  issueDigest,
  syncedIssue,
  syncFieldsDigest,
  SYNC_FIELDS,
} from "../../hosted/v3-issue-digest.ts";
export const hostedWork: WorkFamily = defineHostedFamily({
  operations,
  commands: EXPOSED,
  tools: MCP_TOOLS,
  preflight: PROJECT_PREFLIGHT_TOOL,
  ...storedIssues,
  actions: {},
  deliveryValid: isCloudDeliveryPolicy,
  labelsValid: (value: unknown) =>
    validateWithSchema(config.properties.labelOrder, value).length === 0,
  refusals: {
    known: isCloudRefusalReasonId,
    checked: checkedCloudRefusalReason,
    unsupported: laneRefusalMessages,
    reopen: REOPEN_DISABLED,
    files: FILE_DECLARATION_REFUSALS,
  },
  sync: {
    fields: SYNC_FIELDS,
    digest: syncFieldsDigest,
    merge(previous: object | undefined, patch: object, prefix: string) {
      const current = { ...previous };
      for (const key of SYNC_FIELDS) Reflect.deleteProperty(current, key);
      const value = syncedIssue({ ...current, ...patch }, prefix);
      return { value, digest: issueDigest(value, prefix) };
    },
    project: syncedIssue,
    recordDigest: issueDigest,
  },
  evidence: storedEvidence,
  snapshot(incarnation: string, rows: readonly PreflightDecisionInput[]) {
    const active = activeOrderedDecisions(rows);
    return {
      snapshotRev: computeSnapshotRev(incarnation, "cloud", active),
      activeDecisionIds: active.map((decision) => decision.id),
    };
  },
  pack(
    project: string,
    incarnation: string,
    rows: Parameters<typeof preflightRows>[0],
  ) {
    const { decisions, docDrift, notes, priorities } = preflightRows(rows);
    return packProjectPreflight({
      project,
      incarnation,
      visibility: "cloud",
      decisions,
      notes,
      priorities,
      doc_drift: docDrift,
      mandatoryRules: [],
    });
  },
  lanes: {
    read: readLaneControl,
    transition: transitionLaneControl,
    inputValid(op: string, value: unknown) {
      const schema =
        op === "lane.control"
          ? ControlInput
          : op === "lane.resume"
            ? ResumeInput
            : op === "lane.dispatch"
              ? Input
              : op === "lane.stop"
                ? StopInput
                : undefined;
      return (
        schema !== undefined && validateWithSchema(schema, value).length === 0
      );
    },
    resultValid(
      kind: "control" | "resume" | "approval" | "dispatch",
      value: unknown,
    ) {
      const schema =
        kind === "control"
          ? ControlOutput
          : kind === "resume"
            ? ResumeOutput
            : kind === "approval"
              ? ResumeOutput.$defs.ApprovalRequired
              : Output;
      return validateWithSchema(schema, value).length === 0;
    },
  },
  leases: {
    exclusive(input: unknown) {
      return validClaim(input) ? leaseInput(input) : undefined;
    },
    timed: leaseInput,
    release(input: unknown) {
      const checked = validate.validateItemRef(input);
      return checked.ok ? { id: checked.value.id, ttlMs: 0 } : undefined;
    },
    grant(id: string, lease: { generation: number; expiresAt: string }) {
      const grant = {
        id,
        generation: lease.generation,
        expiresAt: lease.expiresAt,
      };
      return validate.validateLeaseGrant(grant).ok ? grant : undefined;
    },
    readSet(
      key: string,
      revision: number,
      dependencies: readonly (readonly [
        string,
        { revision: number } | undefined,
      ])[],
    ) {
      return [
        { key, expectRevision: revision },
        ...dependencies.map(([dependency, found]) => ({
          key: "issue:" + dependency,
          expectRevision: found?.revision ?? 0,
        })),
      ];
    },
    replayId: (id: string) => "work-" + id.replace(/^.*-/, ""),
  },
  prefixValid: (value: unknown) =>
    validateWithSchema(config.properties.idPrefix, value).length === 0,
  validateClose: (value: unknown) => validateWithSchema(closeSchema, value),
  refValid: (value: unknown) => validate.validateItemRef(value).ok,
  listValid: validRoot(ListItemsInput),
  commentsValid: validRoot(CommentsInput),
  commentsResultValid: validRoot(CommentsOutput),
  recordsValid: validRoot(Records),
  writes: {
    createValue(
      fields: CreateItemInput,
      number: number,
      prefix: string,
      now: number,
    ) {
      return {
        ...fields,
        id: "work-" + number,
        prefix,
        status: "open",
        labels: fields.labels ?? [],
        dependsOn: [],
        createdAt: new Date(now).toISOString(),
      };
    },
    closeValue(
      previous: object,
      receipt: string | undefined,
      withoutReceipt: string | undefined,
      reason: string | undefined,
    ) {
      return {
        ...previous,
        status: "closed",
        ...(receipt === undefined ? { withoutReceipt } : { receipt }),
        ...(reason === undefined ? {} : { closeReason: reason }),
      };
    },
    commentResult(
      id: string,
      prefix: string,
      commentId: string,
      generation: number | undefined,
    ) {
      const result = {
        id: prefix + "-" + id.slice(5),
        commentId,
        ...(generation === undefined ? {} : { generation }),
      };
      return validate.validateCommentOutput(result).ok ? result : undefined;
    },
    create(input: unknown) {
      const checked = validate.validateCreateItemInput(input);
      if (!checked.ok) return undefined;
      const { kind } = checked.value;
      if (
        kind !== undefined &&
        !["task", "bug", "feature", "epic"].includes(kind)
      )
        return "kind must be one of task, bug, feature, epic";
      return normalized(checked.value, true);
    },
    update(input: unknown) {
      const checked = validate.validateUpdateItemInput(input);
      return checked.ok ? normalized(checked.value) : undefined;
    },
    fileError: (value: object) =>
      overFileDeclarationBudget(value)
        ? FILE_DECLARATION_REFUSALS.size
        : undefined,
    depValid: (value: unknown) =>
      validateWithSchema(DepInput, value).length === 0,
    linkValid: (value: unknown) =>
      validateWithSchema(LinkInput, value).length === 0,
    urlValid: (url: string) => /^https?:\/\/[^\s/]+(?:\/[^\s]*)?$/.test(url),
    recordValid: (value: unknown) => validate.validateStateRecord(value).ok,
    commentValid: (value: unknown) => validate.validateCommentInput(value).ok,
  },
});
function schema(op: string, input: string, output: string) {
  const declaration = operations["issue." + op];
  if (
    declaration?.input !== "schemas/" + input + ".json" ||
    declaration.output !== "schemas/" + output + ".json"
  )
    throw new Error("Unexpected schemas for issue." + op);
}
for (const op of ["list", "ready", "blocked", "stale"])
  schema(op, "ListItemsInput", "ListItemsOutput");
schema("links", "links.input", "records");
schema("comments", "comments.input", "comments.output");
schema("show", "ItemRef", "TrackerItem");
schema("create", "CreateItemInput", "TrackerItem");
schema("update", "UpdateItemInput", "TrackerItem");
schema("close", "CloseInput", "TrackerItem");
schema("dep", "dep", "TrackerItem");
schema("link", "link", "record");
schema("comment", "CommentInput", "CommentOutput");
schema("claim", "claim.input", "claim.output");
schema("renew", "ClaimInput", "LeaseGrant");
schema("release", "ReleaseInput", "ItemRef");
