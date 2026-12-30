import { defaultLevel, validUtcIso } from "../blocks/memory/validity.ts";
import type { Catalog } from "../core/catalog/index.ts";
import { isObject } from "../core/config/pointer.ts";
import {
  digest,
  refuse,
  TrustStore,
  type TrustRecord,
} from "../core/trust/index.ts";
import type { InvocationRequest, ResultEnvelope } from "../generated/types.ts";
import { isIntentRequest } from "../contract/retry-key.ts";
import { grantCommand } from "./grant-command.ts";
import { memoryProblem } from "./memory-secrets.ts";

function noteInput(
  catalog: Catalog,
  request: InvocationRequest,
  revision: string,
  inProject: boolean,
) {
  const { input } = request;
  if (!isObject(input)) return;
  const { operation, block } = catalog.resolve(request.op);
  const add = operation.declaredOp === "memory.add";
  if (!add && operation.declaredOp !== "memory.search") return;
  const config = catalog.config.blocks[operation.instance]?.config;
  const id = isObject(config) ? config.projectNotes : undefined;
  if (typeof id !== "string") return;
  const levels = isObject(config) ? config.levels : undefined;
  const policy = isObject(levels) && levels[request.caller];
  const level = input.level ?? defaultLevel(policy, inProject);
  if (level !== "project") return;
  if (
    input.id !== undefined ||
    input.verify ||
    input.kind === "brainstorm" ||
    (Array.isArray(input.tags) &&
      input.tags.some((tag) => tag === "rule" || tag === "decision"))
  )
    return;
  const key = add ? "text" : "query";
  const unsupported = Object.keys(input).filter(
    (name) =>
      name !== "level" &&
      name !== key &&
      !(!add && name === "limit") &&
      !(add && name === "kind" && input.kind === "note"),
  );
  if (isIntentRequest(request.requestId)) unsupported.push("intent_id");
  if (unsupported.length)
    refuse(
      "INPUT_INVALID",
      `${id} does not support ${unsupported.join(", ")} for private project notes.`,
    );
  const limit = typeof input.limit === "number" ? input.limit : 10;
  const problem = memoryProblem({ text: input[key] });
  if (problem) refuse("INPUT_INVALID", problem);
  const repair = `forge config apply --input '${JSON.stringify({ expectRevision: revision, patch: [{ op: "remove", path: "/blocks/" + operation.instance + "/config/projectNotes" }] })}'`;
  return { input, operation, block, add, id, key, limit, repair };
}

export function notesProblem(catalog: Catalog, id: string): string {
  try {
    notesProvider(catalog, id);
    return "";
  } catch (error) {
    return error instanceof Error ? error.message : "Invalid notes provider";
  }
}

function notesProvider(catalog: Catalog, id: string, add = true, repair = "") {
  const entries = catalog
    .list()
    .map((op) => ({ op, ...catalog.resolve(op) }))
    .filter((entry) => entry.block.manifest.id === id);
  const provider = entries[0]?.block;
  if (!provider || provider.shipped)
    refuse(
      "PROVIDER_MISSING",
      `Install and enable outside notes block ${id}, or switch back.`,
      { repair },
    );
  const { manifest, digest: captured } = provider;
  const noun = id.split("/").at(-1);
  const write = noun + ":write";
  const selected = entries.find(
    (entry) => entry.operation.declaredOp === noun + (add ? ".add" : ".search"),
  );
  if (
    !selected ||
    entries.length !== 2 ||
    manifest.profile !== "trusted-action/v2" ||
    manifest.requires?.length !== 1 ||
    manifest.requires[0]?.interface !== "forge.device-project-state@1" ||
    manifest.provides?.length ||
    Object.keys(manifest.operations).length !== 2 ||
    entries.some((entry) => {
      const op = entry.operation;
      return (
        entry.block !== provider ||
        op.declaration.context !== "project" ||
        !(op.declaredOp === noun + ".add"
          ? op.declaration.effects.length === 1 &&
            op.declaration.effects[0] === write
          : op.declaredOp === noun + ".search" &&
            op.declaration.effects.length === 0)
      );
    })
  )
    refuse(
      "INPUT_INVALID",
      `${id} must offer only add and search using only forge.device-project-state@1 and ${write} on add.`,
      { repair },
    );
  return { captured, noun, write, selected };
}

export function chosenNotes(
  catalog: Catalog,
  request: InvocationRequest,
  read: (key: string) => TrustRecord | undefined,
  scope: () => string,
  revision: string,
  call: { inProject: boolean; didCommit: boolean },
  namespace: (id: string) => string,
):
  | {
      trust: TrustStore;
      request: InvocationRequest;
      answer(reply: ResultEnvelope): ResultEnvelope;
    }
  | undefined {
  const parsed = noteInput(catalog, request, revision, call.inProject);
  if (!parsed) return;
  const { input, operation, block, add, id, key, limit, repair } = parsed;
  const provider = notesProvider(catalog, id, add, repair);
  const { captured, noun, write, selected } = provider;
  const approvedScope = scope();
  const approved = () => {
    const record = read(captured);
    if (!record?.admitted)
      refuse(
        "ADMISSION_REQUIRED",
        `Install or admit the current code of ${id} before approving notes.`,
        { repair: "forge block admit " + captured },
      );
    if (
      approvedScope !== scope() ||
      !record.noteScopes?.includes(approvedScope)
    )
      refuse(
        "APPROVAL_REQUIRED",
        `Approve ${id} for notes in this project at a terminal.`,
        {
          repair: grantCommand(captured, ["project-notes:write"]),
        },
      );
  };
  approved();
  class NoteTrust extends TrustStore {
    override check(hash: string, effects: readonly string[]) {
      if (hash !== captured || effects.some((effect) => effect !== write))
        refuse("GRANT_REQUIRED", "Unexpected notes capability");
      approved();
    }
  }
  const project = {
    id: digest(namespace(id)).slice(7, 23),
    name: noun,
  };
  const invalid = (reason: string): never => {
    const message = add ? reason + " Check before retrying." : reason;
    const retry = add ? "reconcile_first" : "never";
    return refuse("OUTPUT_INVALID", message, { retry });
  };
  const noteId = (n: unknown) => {
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 999999999)
      return invalid(`Invalid note id from ${id}`);
    return "project/" + project.id + "/note-" + n;
  };
  const notice = `Private project notes from ${id} stay on this device and are never sent to Forge cloud.`;
  return {
    trust: new NoteTrust(),
    request: { ...request, op: selected.op, input: { [key]: input[key] } },
    answer(reply: ResultEnvelope): ResultEnvelope {
      if (add && call.didCommit && !reply.ok)
        invalid(`Write committed by ${id}.`);
      if (!reply.ok) return { ...reply, op: request.op };
      if (add && !call.didCommit)
        refuse("OUTPUT_INVALID", `Nothing was saved by ${id}.`);
      const seen = new Set<unknown>();
      const raw = reply.result;
      if (!isObject(raw)) return invalid(`Invalid answer from ${id}`);
      const hits = raw.hits;
      if (!add && (!Array.isArray(hits) || hits.length > 50))
        refuse("OUTPUT_INVALID", `Invalid search hits from ${id}`);
      const result = add
        ? { status: "added", id: noteId(raw.id), notice }
        : {
            hits: Array.isArray(hits)
              ? hits.map((hit) => {
                  if (
                    !isObject(hit) ||
                    typeof hit.text !== "string" ||
                    typeof hit.updatedAt !== "string" ||
                    !validUtcIso(hit.updatedAt) ||
                    seen.has(hit.id)
                  )
                    refuse("OUTPUT_INVALID", `Invalid search hit from ${id}`);
                  seen.add(hit.id);
                  return {
                    id: noteId(hit.id),
                    level: "project",
                    origin: { level: "project", project },
                    score: 1,
                    tags: [],
                    updatedAt: hit.updatedAt,
                    revision: 1,
                    trust: "unreviewed",
                    snippet: {
                      kind: "untrusted",
                      source: id,
                      receivedAt: hit.updatedAt,
                      text: hit.text,
                    },
                  };
                })
              : [],
            matched: Array.isArray(hits) ? hits.length : 0,
            scanned: Array.isArray(hits) ? hits.length : 0,
            truncated: Array.isArray(hits) && hits.length > limit,
          };
      if (!block.validate(operation.declaration.output, result))
        invalid(`Invalid notes result from ${id}`);
      result.hits?.splice(limit);
      const warning = { code: "MEMORY_THIS_DEVICE_ONLY", message: notice };
      return {
        ...reply,
        op: request.op,
        result,
        warnings: reply.warnings.concat(warning),
      };
    },
  };
}
