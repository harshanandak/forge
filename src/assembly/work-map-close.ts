import {
  isCloudDeliveryPolicy,
  type CloudDeliveryPolicy,
} from "../blocks/work/cloud-delivery-policy.ts";
import {
  jsonBytes,
  overFileDeclarationBudget,
} from "../blocks/work/file-declarations.ts";
import { learnMergeFiles } from "../blocks/work/merge-files.ts";
import type { BoundProject } from "../blocks/work/record-primitives.ts";
import workConfig from "../blocks/work/schemas/config.json" with { type: "json" };
import { ForgeFailure } from "../contract/failure.ts";
import { decideLease } from "../contract/lease.ts";
import { digestValue, isObject } from "../core/config/pointer.ts";
import { failureEnvelope } from "../core/runtime/index.ts";
import type {
  CloseInput,
  ItemRef,
  LeaseHeldContext,
  ResultEnvelope,
  TrackerItem,
  UpdateItemInput,
} from "../generated/types.ts";
import { validateTrackerItem } from "../generated/validators.ts";

type Command<Input> = {
  readonly op: string;
  readonly requestId: string;
  readonly input: Input;
  readonly context: LeaseHeldContext;
};

export type CloudCloseRequest = Command<
  Pick<CloseInput, "id" | "reason"> & {
    readonly pr: number;
  }
>;

type LearnedFiles = ReturnType<typeof learnMergeFiles>;
type FileUpdate = LearnedFiles & Pick<UpdateItemInput, "id" | "expectRevision">;
type FencedClose = CloudCloseRequest & {
  readonly closeRevision: number | "replay";
};

type PullEvidence = Omit<CloudDeliveryPolicy, "repository"> &
  Record<"state" | "url" | "merge" | "head", string>;

export interface CloudCloseDeps {
  readonly project: BoundProject;
  readonly device: string;
  readonly now: () => number;
  readonly show: (call: Command<ItemRef>) => Promise<TrackerItem>;
  readonly links: (
    call: Command<ItemRef> & { includeDeliveryPolicy: true },
  ) => Promise<{
    readonly records: readonly { readonly value: unknown }[];
    readonly truncated?: boolean;
    readonly deliveryPolicy?: unknown;
  }>;
  readonly repository: () => Promise<string>;
  readonly verify: (url: string) => Promise<PullEvidence>;
  readonly readFiles: (
    merge: string,
    head: string,
    refuse: (code: string, message: string) => never,
  ) => Promise<readonly string[]>;
  readonly update: (call: Command<FileUpdate>) => Promise<ResultEnvelope>;
  readonly close: (call: FencedClose) => Promise<ResultEnvelope>;
}

const learningCode = "MERGE_FILES_UNVERIFIABLE";
const canonicalPull =
  /^https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)$/;
const sha = (value: string) => value.length === 40 && /^[0-9a-f]+$/.test(value);
const storedId = (id: string) => id.replace(/^.*-/, "work-");
const samePaths = (
  left: readonly string[] | undefined,
  right: readonly string[],
) =>
  left?.length === right.length &&
  right.every((path, index) => left[index] === path);

function hasFiles(item: TrackerItem, files: LearnedFiles): boolean {
  return (
    item.filesAt === files.filesAt &&
    samePaths(item.actualFiles, files.actualFiles) &&
    samePaths(item.expectedFiles, files.expectedFiles)
  );
}

function learningRefusal(
  message: string,
  repair = `${message}. Inspect the delivery and correct the issue file declaration before retrying.`,
): never {
  throw new ForgeFailure({
    code: learningCode,
    message,
    retry: "never",
    repair,
  });
}

function failed(op: string, error: unknown, repair?: string): ResultEnvelope {
  const cause =
    error instanceof ForgeFailure
      ? error
      : new ForgeFailure({
          code: "UNAVAILABLE",
          message: "No usable answer was received.",
          retry: "reconcile_first",
        });
  return withRepair({ ...failureEnvelope(undefined, cause), op }, repair);
}

function withRepair(result: ResultEnvelope, repair: string | undefined) {
  return result.ok || repair === undefined
    ? result
    : { ...result, error: { ...result.error, repair } };
}

function refuse(code: string, message: string): never {
  throw new ForgeFailure({ code, message, retry: "never" });
}

function newestDelivery(records: readonly { readonly value: unknown }[]) {
  const latest = records.findLast(
    ({ value }) => isObject(value) && value.relation === "delivers",
  )?.value;
  return isObject(latest) ? latest.url : undefined;
}

async function deliveryPaths(
  deps: CloudCloseDeps,
  url: string,
  policy: CloudDeliveryPolicy,
) {
  try {
    const pull = await deps.verify(url);
    if (pull.state !== "MERGED" || pull.url !== url)
      learningRefusal("GitHub did not return the requested merged PR");
    if (!sha(pull.merge) || !sha(pull.head))
      learningRefusal("GitHub did not return immutable commit SHAs");
    if (
      pull.repositoryId !== policy.repositoryId ||
      pull.baseBranch !== policy.baseBranch
    )
      learningRefusal("PR repository or base is outside delivery policy");
    const paths = await deps.readFiles(
      pull.merge,
      pull.head,
      (_code, message) =>
        learningRefusal(
          message,
          `${message}. Fetch the merge and parent objects from ${policy.repository} and retry. A shallow checkout may need more history.`,
        ),
    );
    return { paths, merge: pull.merge };
  } catch (error) {
    if (error instanceof ForgeFailure && error.error.code === learningCode)
      throw error;
    return learningRefusal("Could not read complete merge evidence");
  }
}

function finalFiles(
  item: TrackerItem,
  paths: readonly string[],
  merge: string,
) {
  if (paths.length > 1_024)
    learningRefusal(
      `Merge contains ${paths.length} paths, above the 1,024-path diff limit`,
    );
  const cumulative = new Set([...(item.actualFiles ?? []), ...paths]);
  const count = cumulative.size;
  const [field, limit] =
    count > 1_024
      ? ["Cumulative actualFiles", 1_024]
      : ["Final expectedFiles", 256];
  if (count > limit)
    learningRefusal(
      `${field} has ${count} paths, above the ${limit}-entry limit`,
    );
  const oversized = [...cumulative].find((path) => [...path].length > 1_024);
  if (oversized !== undefined)
    learningRefusal(
      `A path has ${[...oversized].length} code points, above the 1,024-point limit`,
    );
  const learned = learnMergeFiles(item, paths, merge, false, (_code, message) =>
    learningRefusal(message),
  );
  const candidate = {
    ...item,
    lease: undefined,
    revision: undefined,
    updatedAt: undefined,
    id: storedId(item.id),
    dependsOn: item.dependsOn.map(storedId),
    parent: item.parent && storedId(item.parent),
    prefix: "x".repeat(workConfig.properties.idPrefix.maxLength),
    ...learned,
  };
  if (overFileDeclarationBudget(candidate))
    learningRefusal(
      `Issue with learned files may use ${jsonBytes(candidate)} bytes, above the 80 KiB JSON budget`,
    );
  return learned;
}

async function terminalClose(deps: CloudCloseDeps, request: FencedClose) {
  try {
    const response = await deps.close(request);
    if (response.ok || request.closeRevision === "replay") return response;
    const recovery =
      response.error.code === "REVISION_CONFLICT"
        ? "The issue changed before close. Use issue.show to inspect the current file plan before retrying."
        : "File learning was saved and the issue may still be open. Use issue.show before proceeding. The saved expectedFiles excludes planned-only paths. If more work is needed, use issue.update to revise the open issue's plan. Use a fresh request ID after repairing a recorded refusal.";
    return withRepair(
      response,
      [response.error.repair, recovery].filter(Boolean).join(" "),
    );
  } catch (error) {
    return failed(
      request.op,
      error,
      `Close acceptance is unknown. Use issue.show, then replay the exact issue.close command with request ID ${request.requestId}.`,
    );
  }
}

export async function coordinateCloudClose(
  deps: CloudCloseDeps,
  request: CloudCloseRequest,
): Promise<ResultEnvelope> {
  const { context, requestId } = request;
  const { id, pr } = request.input;
  const { project } = deps;
  try {
    if (context.project.id !== project.project)
      refuse("INPUT_CONFLICT", "Close context names another cloud project");
    if (
      context.session.device !== undefined &&
      context.session.device !== deps.device
    )
      refuse("AUTH_DEVICE_MISMATCH", "Close context names another device");

    const ref = { requestId, context, input: { id } };
    const show = { ...ref, op: "issue.show" };
    const item = await deps.show(show);
    const stored = storedId(item.id);
    if (stored !== storedId(id))
      refuse("INPUT_CONFLICT", "Cloud show returned a different issue");
    if (item.status === "closed")
      return terminalClose(deps, { ...request, closeRevision: "replay" });

    const subject = `issue:${stored}`;
    const lease = decideLease(item.lease, {
      mode: "held",
      subject,
      holder: {
        actor: context.actor,
        session: { ...context.session, device: deps.device },
      },
      generation: context.leaseGeneration,
      nowMs: deps.now(),
    });
    if (!lease.ok) throw new ForgeFailure(lease.error);

    const links = await deps.links({
      ...ref,
      op: "issue.links",
      includeDeliveryPolicy: true,
    });
    if (links.truncated) learningRefusal("Cloud issue links were incomplete");
    const policy = links.deliveryPolicy;
    if (!isCloudDeliveryPolicy(policy))
      learningRefusal("No admitted delivery policy");
    const url = newestDelivery(links.records);
    const pull = typeof url === "string" ? canonicalPull.exec(url) : null;
    if (!pull || pull[0] !== url || pull[2] !== String(pr))
      refuse("INPUT_INVALID", "Newest delivery must name the requested PR");
    const repos = [pull[1]!, await deps.repository()];
    if (
      repos.some(
        (repo) => repo.toLowerCase() !== policy.repository.toLowerCase(),
      )
    )
      refuse("INPUT_INVALID", "Newest delivers link names another repository");

    const { paths, merge } = await deliveryPaths(deps, pull[0], policy);
    const files = finalFiles(item, paths, merge);
    let revision = item.revision;
    if (hasFiles(item, files)) {
      const current = await deps.show(show);
      if (current.revision !== item.revision)
        refuse("REVISION_CONFLICT", "Issue changed. Read it before retrying.");
    } else {
      const input = { id, expectRevision: item.revision, ...files };
      const digest = digestValue({ project, requestId, subject, input });
      try {
        const updated = await deps.update({
          op: "issue.update",
          requestId: `learn-${digest}`,
          context,
          input,
        });
        if (!updated.ok) return { ...updated, op: request.op };
        const ack = validateTrackerItem(updated.result);
        if (!ack.ok) refuse("UNAVAILABLE", "Update did not return an issue");
        const written = ack.value;
        if (
          storedId(written.id) !== stored ||
          written.revision !== revision + 1 ||
          !hasFiles(written, files)
        )
          refuse("UNAVAILABLE", "Update did not confirm the learned files");
        revision = written.revision;
      } catch (error) {
        return failed(
          request.op,
          error,
          "Learning update acceptance is unknown. Use issue.show to read the saved fields before retrying issue.close.",
        );
      }
    }
    return terminalClose(deps, { ...request, closeRevision: revision });
  } catch (error) {
    return failed(request.op, error);
  }
}
