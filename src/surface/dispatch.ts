import { createHash, randomUUID } from "node:crypto";
import { ForgeFailure, foregroundRequired } from "../contract/failure.ts";
import {
  homeUnreachable,
  liveClaimUnavailable,
} from "../contract/home-errors.ts";
import { closestNames, SchemaRegistry } from "../contract/schema.ts";
import { inputError } from "../contract/input-error.ts";
import {
  INTENT_ID_PATTERN,
  INTENT_INVALID_MESSAGE,
  intentMessage,
  intentRequestId,
  withIntentField,
} from "../contract/retry-key.ts";
import { SCHEMA_DOCUMENTS } from "../generated/schemas.ts";
import type {
  AmbientContext,
  Caller,
  FailureEnvelope,
  ForgeError,
  InvocationRequest,
  ResultEnvelope,
  OperationDeclaration,
} from "../generated/types.ts";
import { cliOperation, type McpCandidate } from "../contract/mcp.ts";
import { formerTarget, warnFormer, type SurfaceCatalog } from "./catalog.ts";
import { displayEnvelope, failure } from "./result.ts";
import { runBatch, type BatchRuntime } from "./mcp-batch.ts";
import { discoveryOperations } from "./discovery.ts";
import { validateInvocationRequest } from "../generated/validators.ts";
import { observeFriction } from "./friction.ts";

export interface ReportFailure {
  readonly op: string;
  readonly code: string;
  readonly kind: "bug" | "missing" | "friction";
  readonly message: string;
}

export interface CatalogCallPolicy {
  readonly refuseWrite?: (entry: McpCandidate) => ForgeError | undefined;
  readonly callHint?: (entry: McpCandidate) => string;
}

export interface CallOptions {
  readonly caller: Caller;
  readonly foreground?: boolean;
  readonly signal?: AbortSignal;
  readonly onReportFailure?: (failure: ReportFailure) => void;
  readonly captureSilentNouns?: readonly string[];
  /** Host-owned interactive fallback when an operation requires conversation approval. */
  readonly confirmHuman?: (op: string, input: unknown) => Promise<boolean>;
  readonly readOnly?: boolean;
  readonly context?: AmbientContext;
  readonly requestId?: string;
  readonly dryRun?: boolean;
  readonly explicitContext?: boolean;
  readonly cacheReplies?: boolean;
  readonly batch?: BatchRuntime;
  readonly catalogCallPolicy?: CatalogCallPolicy;
  /** The embedding resolves local identity only when the declared context needs it. */
  readonly resolveContext?: (
    declaration: OperationDeclaration,
    context: AmbientContext,
    explicitContext: boolean,
  ) => AmbientContext;
}

export function success(op: string, result: unknown): ResultEnvelope {
  return { ok: true, op, status: "OK", result, warnings: [] };
}

export function notifyReportFailure(
  options: CallOptions,
  failure: ReportFailure,
): void {
  if (options.dryRun === true) return;
  if (options.captureSilentNouns?.includes(failure.op.split(".")[0]!)) return;
  try {
    options.onReportFailure?.(failure);
  } catch {
    return;
  }
}

export function visible(
  catalog: SurfaceCatalog,
  caller: Caller,
  readOnly = false,
  requestedOp?: string,
): ReturnType<SurfaceCatalog["list"]> {
  return [...discoveryOperations, ...catalog.list(requestedOp)].filter(
    (c) =>
      c.admitted &&
      (c.declaration.callers?.includes(caller) ?? caller === "human") &&
      (!readOnly || c.declaration.effects.length === 0),
  );
}

export function withRetrySchema(entry: McpCandidate): McpCandidate {
  if (entry.declaration.retryKey !== true) return entry;
  return {
    ...entry,
    inputSchema: entry.projectSchema
      ? entry.projectSchema("input")
      : withIntentField(entry.inputSchema),
  };
}

/** Core entries carry their block and operation for admission only; their public listing shows neither, as before. */
function publicEntry(entry: McpCandidate): McpCandidate {
  if (!discoveryOperations.includes(entry)) return withRetrySchema(entry);
  const { blockId: _block, declaredOp: _declared, ...shown } = entry;
  return shown;
}

const DEFAULT_SEARCH_LIMIT = 10;
const MAX_SEARCH_LIMIT = 20;

function oneLineSummary(summary: string): string {
  const firstSentence = /^.*?[.!?](?=\s|$)/s.exec(summary)?.[0];
  return (firstSentence ?? summary).replace(/\s+/g, " ").trim();
}

function wordTokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function searchEntry(
  entry: McpCandidate,
  callHint?: (entry: McpCandidate) => string,
): {
  op: string;
  declaredOp?: string;
  summary: string;
  effects: readonly string[];
  call: string;
} {
  const { op, declaredOp, declaration, docs } = entry;
  return {
    op,
    ...(declaredOp !== undefined && declaredOp !== op ? { declaredOp } : {}),
    summary: oneLineSummary(docs.summary),
    effects: declaration.effects,
    call:
      callHint !== undefined
        ? callHint(entry)
        : op.startsWith("catalog.")
          ? op
          : `catalog.call { op: "${op}" }`,
  };
}

function scoreCandidate(
  entry: McpCandidate,
  tokens: readonly string[],
): { matchedTokens: number; score: number } {
  const opText = `${entry.op} ${entry.declaredOp ?? ""}`.toLowerCase();
  const opWords = new Set(wordTokens(opText));
  const titleText = entry.docs.title.toLowerCase();
  const titleWords = new Set(wordTokens(titleText));
  const summaryText = entry.docs.summary.toLowerCase();
  const summaryWords = new Set(wordTokens(summaryText));
  const descriptionText = (entry.docs.description ?? "").toLowerCase();
  const descriptionWords = new Set(wordTokens(descriptionText));
  let matchedTokens = 0;
  let score = 0;
  for (const token of tokens) {
    let tokenScore = 0;
    if (opWords.has(token)) tokenScore += 10;
    else if (opText.includes(token)) tokenScore += 5;
    if (titleWords.has(token)) tokenScore += 4;
    else if (titleText.includes(token)) tokenScore += 1;
    if (summaryWords.has(token)) tokenScore += 3;
    else if (summaryText.includes(token)) tokenScore += 1;
    if (descriptionWords.has(token)) tokenScore += 2;
    else if (descriptionText.includes(token)) tokenScore += 1;
    if (tokenScore > 0) {
      matchedTokens += 1;
      score += tokenScore;
    }
  }
  return { matchedTokens, score };
}

function searchCatalog(
  entries: readonly McpCandidate[],
  query: string,
  requestedLimit?: number,
  callHint?: (entry: McpCandidate) => string,
) {
  const tokens = [...new Set(wordTokens(query))];
  if (tokens.length === 0) return [];
  const limit = Math.min(
    requestedLimit ?? DEFAULT_SEARCH_LIMIT,
    MAX_SEARCH_LIMIT,
  );
  return entries
    .map((entry) => ({ entry, ...scoreCandidate(entry, tokens) }))
    .filter((item) => item.matchedTokens > 0)
    .sort(
      (a, b) =>
        b.matchedTokens - a.matchedTokens ||
        b.score - a.score ||
        (a.entry.op < b.entry.op ? -1 : a.entry.op > b.entry.op ? 1 : 0),
    )
    .slice(0, limit)
    .map((item) => searchEntry(item.entry, callHint));
}

function compactEntry({ op, declaredOp, docs }: McpCandidate): {
  op: string;
  declaredOp?: string;
  summary: string;
} {
  const firstSentence = /^.*?[.!?](?=\s|$)/s.exec(docs.summary)?.[0];
  return {
    op,
    ...(declaredOp !== undefined && declaredOp !== op ? { declaredOp } : {}),
    summary: firstSentence ?? docs.summary,
  };
}

export function suggestions(
  name: string,
  catalog: SurfaceCatalog,
  caller: Caller,
): string[] {
  return closestNames(
    name,
    visible(catalog, caller).map((entry) => entry.op),
  );
}
function withHint(
  result: FailureEnvelope,
  hint: ForgeError["hint"],
): FailureEnvelope {
  return hint === undefined
    ? result
    : { ...result, error: { ...result.error, hint } };
}

const commandHelp = "Run forge --help to list commands.";

export function unknownCommand(
  catalog: SurfaceCatalog,
  op: string,
): { op: string; message: string; hint?: string } {
  const noun = op.split(".")[0]!;
  const known = [...discoveryOperations, ...catalog.list(op)].flatMap(
    (entry) => [entry.op, cliOperation(entry)],
  );
  if (known.includes(op)) return { op, message: `Unknown operation: ${op}` };
  if (known.some((name) => name.split(".")[0] === noun))
    return { op: noun, message: `Unknown ${noun} command`, hint: commandHelp };
  return {
    op: "unknown",
    message: "Unknown command",
    hint: catalog.disabledBlockHint?.(noun) ?? commandHelp,
  };
}

/** All execution, including overflow tools and hooks, joins the injected runtime here. */
export async function dispatch(
  catalog: SurfaceCatalog,
  op: string,
  input: unknown,
  options: CallOptions,
  listed?: readonly McpCandidate[],
): Promise<ResultEnvelope> {
  const args = op === "catalog.call" ? record(input) : undefined;
  const former =
    typeof args?.op === "string"
      ? formerTarget(catalog.list(args.op), args.op)
      : undefined;
  if (former) input = { ...args, op: former.op };
  const result = warnFormer(
    await dispatchKeyed(catalog, op, input, options, listed),
    former,
  );
  if (
    options.dryRun !== true &&
    !options.captureSilentNouns?.includes(op.split(".")[0]!)
  )
    for (const friction of observeFriction(op, input, result))
      notifyReportFailure(options, friction);
  const reply = displayEnvelope(result);
  const confirm = options.batch?.pending.get(result);
  if (confirm) options.batch?.pending.set(reply, confirm);
  return reply;
}

async function dispatchKeyed(
  catalog: SurfaceCatalog,
  op: string,
  input: unknown,
  options: CallOptions,
  listed?: readonly McpCandidate[],
): Promise<ResultEnvelope> {
  const { intent_id: intentId, ...rest } = record(input) ?? {};
  const entry = (listed ?? catalog.list(op)).find(
    (candidate) => candidate.op === op,
  );
  if (intentId === undefined || entry?.declaration.retryKey !== true)
    return dispatchRaw(catalog, op, input, options, entry);
  if (typeof intentId !== "string" || !INTENT_ID_PATTERN.test(intentId))
    return failure("INPUT_INVALID", INTENT_INVALID_MESSAGE);
  const result = await dispatchRaw(
    catalog,
    op,
    rest,
    {
      ...options,
      requestId: intentRequestId(
        createHash("sha256")
          .update(
            JSON.stringify([
              "forge-intent",
              1,
              entry.declaredOp ?? op,
              intentId,
            ]),
          )
          .digest("hex"),
      ),
    },
    entry,
  );
  const message = result.ok ? undefined : intentMessage(result.error.message);
  return result.ok || message === undefined
    ? result
    : { ...result, error: { ...result.error, message } };
}

async function dispatchRaw(
  catalog: SurfaceCatalog,
  op: string,
  input: unknown,
  options: CallOptions,
  listed?: McpCandidate,
): Promise<ResultEnvelope> {
  if (
    options.readOnly &&
    op !== "catalog.call" &&
    discoveryOperations.some(
      (entry) => entry.op === op && entry.declaration.effects.length > 0,
    )
  )
    return failure("UNKNOWN_COMMAND", `Unknown operation: ${op}`);
  const builtin = discoveryOperations.find(
    (entry) => entry.op === op && entry.op.startsWith("catalog."),
  );
  if (builtin !== undefined) {
    const args = record(input);
    if (
      op === "catalog.call" &&
      typeof args?.op === "string" &&
      (catalog.isForegroundOnly?.(args.op) ??
        catalog
          .list(args.op)
          .some(
            (entry) => entry.op === args.op && entry.declaration.foregroundOnly,
          ))
    )
      return failure(foregroundRequired.code, foregroundRequired.message);
    const value =
      op === "catalog.call" && args !== undefined
        ? {
            schemaVersion: "forge.invocation/1",
            requestId: options.requestId ?? randomUUID(),
            input: {},
            context: options.context ?? {},
            caller: options.caller,
            ...args,
          }
        : input;
    const id = "https://core.invalid/input";
    const problems = new SchemaRegistry([
      ...SCHEMA_DOCUMENTS,
      { ...builtin.inputSchema, $id: id },
    ]).validate(id, value, true);
    if (problems.length > 0)
      return {
        ok: false,
        op,
        status: "FAIL",
        error: inputError(
          op,
          problems,
          builtin.docs,
          builtin.inputSchema,
          builtin.declaration.args,
        ),
        warnings: [],
      };
  }
  if (op === "catalog.batch")
    return options.batch
      ? runBatch(
          options.batch,
          input as Parameters<typeof runBatch>[1],
          options.signal,
        )
      : failure(
          "UNKNOWN_COMMAND",
          "Batching requires local MCP with FORGE_MCP_BATCH=1.",
        );
  if (op === "catalog.list") {
    const entries = visible(catalog, options.caller, options.readOnly);
    return success(
      op,
      record(input)?.full === true
        ? entries.map(publicEntry)
        : entries.map(compactEntry),
    );
  }
  if (op === "catalog.search") {
    const args = input as { query: string; limit?: number };
    const entries = visible(catalog, options.caller, options.readOnly);
    return success(
      op,
      searchCatalog(
        entries,
        args.query,
        args.limit,
        options.catalogCallPolicy?.callHint,
      ),
    );
  }
  if (op === "catalog.describe") {
    const { op: name } = input as { op: string };
    const entry = visible(catalog, options.caller, options.readOnly, name).find(
      (c) => c.op === name,
    );
    if (entry !== undefined) return success(op, publicEntry(entry));
    const { message, hint } = unknownCommand(catalog, name);
    return withHint(failure("UNKNOWN_COMMAND", message), hint);
  }
  if (op === "catalog.call") {
    const args = record(input);
    if (typeof args?.op !== "string" || args.op.startsWith("catalog."))
      return failure(
        "INPUT_INVALID",
        "Expected a catalog operation and input.",
      );
    const checked = validateInvocationRequest({
      ...args,
      schemaVersion: args.schemaVersion ?? "forge.invocation/1",
      requestId: args.requestId ?? options.requestId ?? randomUUID(),
      input: args.input === undefined ? {} : args.input,
      context: args.context ?? options.context ?? {},
      caller: options.caller,
    });
    if (!checked.ok)
      return failure("INPUT_INVALID", "Invalid catalog invocation request.");
    const request = checked.value;
    if (options.catalogCallPolicy !== undefined && !options.readOnly) {
      const target = [...discoveryOperations, ...catalog.list(request.op)].find(
        (candidate) => candidate.op === request.op,
      );
      if (
        target !== undefined &&
        (target.declaration.callers?.includes(options.caller) ??
          options.caller === "human") &&
        target.declaration.effects.length > 0
      ) {
        const error = options.catalogCallPolicy.refuseWrite?.(target);
        if (error !== undefined)
          return {
            ok: false,
            op: request.op,
            status: "FAIL",
            error,
            warnings: [],
          };
      }
    }
    return dispatch(catalog, request.op, request.input, {
      caller: options.caller,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.onReportFailure === undefined
        ? {}
        : { onReportFailure: options.onReportFailure }),
      ...(options.captureSilentNouns === undefined
        ? {}
        : { captureSilentNouns: options.captureSilentNouns }),
      ...(options.confirmHuman === undefined
        ? {}
        : { confirmHuman: options.confirmHuman }),
      ...(options.readOnly === undefined ? {} : { readOnly: options.readOnly }),
      context: request.context,
      explicitContext:
        options.explicitContext === true || args.context !== undefined,
      ...(options.resolveContext === undefined
        ? {}
        : { resolveContext: options.resolveContext }),
      requestId: request.requestId,
      ...(options.dryRun === undefined && request.dryRun === undefined
        ? {}
        : { dryRun: options.dryRun === true || request.dryRun === true }),
      ...(options.cacheReplies === true ? { cacheReplies: true } : {}),
    });
  }
  const entry =
    discoveryOperations.find((candidate) => candidate.op === op) ?? listed;
  const declaration = entry?.declaration;
  if (declaration?.foregroundOnly && !options.foreground)
    return {
      ok: false,
      op,
      status: "FAIL",
      error: foregroundRequired,
      warnings: [],
    };
  if (options.readOnly && declaration && declaration.effects.length > 0)
    return failure("UNKNOWN_COMMAND", `Unknown operation: ${op}`);
  if (
    entry === undefined ||
    !(
      entry.declaration.callers?.includes(options.caller) ??
      options.caller === "human"
    )
  ) {
    const error = catalog.diagnose?.(op);
    if (error)
      return {
        ok: false,
        ...(entry !== undefined || catalog.declaresOperation?.(op)
          ? { op }
          : {}),
        status: "FAIL",
        error,
        warnings: [],
      };
    const unknown = unknownCommand(catalog, op);
    const result = failure(
      "UNKNOWN_COMMAND",
      unknown.message,
      suggestions(op, catalog, options.caller),
    );
    if (
      entry === undefined &&
      options.readOnly !== true &&
      !options.captureSilentNouns?.includes(op.split(".")[0]!)
    )
      notifyReportFailure(options, {
        op: unknown.op,
        code: "UNKNOWN_COMMAND",
        kind: "missing",
        message: unknown.message,
      });
    const hint = entry === undefined ? catalog.upgradeHint?.(op) : undefined;
    const template =
      entry === undefined && hint === undefined
        ? catalog.templateHint?.(op, options.caller, options.readOnly)
        : undefined;
    if (template !== undefined)
      return {
        ...result,
        error: {
          ...result.error,
          retry: "reconcile_first",
          hint: template,
        },
      };
    return withHint(result, hint ?? unknown.hint);
  }
  function invocationFailure(result: FailureEnvelope) {
    return result.error.code === "UNKNOWN_COMMAND" &&
      result.error.hint === undefined
      ? withHint(result, catalog.disabledBlockHint?.(op.split(".")[0]!))
      : result;
  }
  try {
    // Before identity resolution and any lookup: a refused op needs neither.
    if (entry?.blockId !== undefined && entry.declaredOp !== undefined)
      await catalog.admit?.(
        entry.blockId,
        entry.declaredOp,
        options.dryRun,
        input,
      );
    const context =
      declaration === undefined || options.resolveContext === undefined
        ? (options.context ?? {})
        : options.resolveContext(
            declaration,
            options.context ?? {},
            options.explicitContext === true,
          );
    const call = namedLease(entry, input, context);
    const held = await heldContext(
      catalog,
      op,
      call.input,
      {
        ...options,
        context: call.context,
      },
      declaration,
    );
    const request = {
      schemaVersion: "forge.invocation/1",
      requestId: options.requestId ?? randomUUID(),
      op,
      input: call.input,
      caller: options.caller,
      context: held.context,
      ...(options.dryRun === undefined ? {} : { dryRun: options.dryRun }),
    } as const;
    const result = await catalog.invoke(
      request,
      options.signal,
      options.cacheReplies === true ? { cacheReplies: true } : undefined,
    );
    if (
      (held.leaseMissing || held.offline) &&
      !result.ok &&
      result.error.code === "CONTEXT_MISSING" &&
      result.error.missing?.length === 1 &&
      result.error.missing[0] === "leaseGeneration"
    ) {
      if (held.offline) return { ...result, error: liveClaimUnavailable };
      const id = String(record(call.input)?.id);
      const acquire = acquireById(catalog, op);
      return {
        ...result,
        error: {
          ...result.error,
          message: `The ${acquire?.op.split(".")[1] ?? "lease"} on ${id} expired or is not held.`,
          repair:
            acquire === undefined
              ? "Take the lease again and try again."
              : `Run \`forge ${cliOperation(acquire).replaceAll(".", " ")} ${id}\` and try again.`,
        },
      };
    }
    if (!result.ok && result.error.code === "INTERNAL")
      notifyReportFailure(options, {
        op,
        code: "INTERNAL",
        kind: "bug",
        message: `INTERNAL ${op}: ${result.error.message}`,
      });
    if (
      !result.ok &&
      result.error.code === "HUMAN_REQUIRED" &&
      entry?.blockId === "forge/memory"
    )
      return {
        ...result,
        error: {
          ...result.error,
          message: `${op}: ${result.error.message}`,
          repair: humanRepair(entry.declaredOp ?? op),
        },
      };
    return result.ok ? result : invocationFailure(result);
  } catch (error) {
    if (error instanceof ForgeFailure) {
      const result = {
        ok: false,
        op,
        status: "FAIL",
        error: error.error,
        warnings: [],
      } as const;
      if (result.error.code === "INTERNAL")
        notifyReportFailure(options, {
          op,
          code: "INTERNAL",
          kind: "bug",
          message: `INTERNAL ${op}: ${result.error.message}`,
        });
      return invocationFailure(result);
    }
    const result = failure(
      "INTERNAL",
      "The runtime did not return a result envelope.",
    );
    notifyReportFailure(options, {
      op,
      code: "INTERNAL",
      kind: "bug",
      message: `INTERNAL ${op}: ${result.error.message}`,
    });
    return result;
  }
}

const RELAYED_OPS = new Set([
  "memory.forget",
  "memory.restore",
  "memory.accept",
  "memory.reject",
  "decision.adopt",
  "decision.supersede",
]);
/** Forget, restore, accept, reject and adopt need Forge's request first, then the owner's relayed reply. */
function humanRepair(op: string): string {
  return RELAYED_OPS.has(op)
    ? `Retry once with approval: {by: "owner", quote: "asking"} to get result.request.ask and a request id. Ask the owner that question in this chat and wait for their reply. Then retry the same input with approval: {request, quote: <their reply, verbatim>, source: {harness, thread}}. Never invent a quote.`
    : "Ask the owner in the conversation, then retry with approval by owner and their words.";
}

function namedLease(
  entry: McpCandidate,
  input: unknown,
  context: AmbientContext,
): { readonly input: unknown; readonly context: AmbientContext } {
  const { leaseGeneration, ...rest } = record(input) ?? {};
  return Number.isSafeInteger(leaseGeneration) &&
    (leaseGeneration as number) > 0 &&
    entry.declaration.leaseMode === "held" &&
    record(entry.inputSchema.properties)?.leaseGeneration !== undefined
    ? {
        input: rest,
        context: { ...context, leaseGeneration: leaseGeneration as number },
      }
    : { input, context };
}

function acquireById(
  catalog: SurfaceCatalog,
  op: string,
): McpCandidate | undefined {
  const noun = `${op.split(".")[0]}.`;
  const entries = catalog.list();
  const owner = entries.find((entry) => entry.op === op)?.blockId;
  const choices = entries.filter(({ blockId, declaration, inputSchema }) => {
    const { required } = inputSchema;
    return (
      blockId === owner &&
      declaration.context === "leased" &&
      declaration.leaseMode === "acquire" &&
      declaration.args?.[0] === "id" &&
      Array.isArray(required) &&
      required.length === 1 &&
      required[0] === "id"
    );
  });
  const local = choices.find((entry) => entry.op.startsWith(noun));
  if (local || !owner) return local;
  const shared = choices.filter((entry) =>
    entries.some(
      (read) =>
        read.blockId === owner && read.op === `${entry.op.split(".")[0]}.show`,
    ),
  );
  return shared.length === 1 ? shared[0] : undefined;
}

/**
 * A held operation on an item that names no lease generation takes the generation of the item's
 * current lease, read internally through the noun's `show` regardless of exposure. Only the number
 * is filled in: the state owner still fences the write to the lease's actor and session, so another
 * session is refused as before.
 */
async function heldContext(
  catalog: SurfaceCatalog,
  op: string,
  input: unknown,
  options: CallOptions,
  declaration?: OperationDeclaration,
): Promise<{
  readonly context: AmbientContext;
  readonly leaseMissing?: boolean;
  readonly offline?: boolean;
}> {
  const context = options.context ?? {};
  const id = record(input)?.id;
  if (
    declaration?.context !== "leased" ||
    declaration.leaseMode === "acquire" ||
    context.session === undefined ||
    context.leaseGeneration !== undefined ||
    typeof id !== "string"
  )
    return { context };
  const entries = catalog.list();
  const lookup = async (request: InvocationRequest) =>
    entries.some((c) => c.op === request.op && c.declaration.foregroundOnly)
      ? failure(foregroundRequired.code, foregroundRequired.message)
      : catalog.invoke(request, options.signal);
  const show = `${op.split(".")[0] ?? ""}.show`;
  const offline = (result: ResultEnvelope) =>
    !result.ok &&
    result.error.code === homeUnreachable.code &&
    result.error.message === homeUnreachable.message;
  let shown: ResultEnvelope | undefined;
  try {
    const request = {
      schemaVersion: "forge.invocation/1",
      requestId: randomUUID(),
      op: show,
      input: {
        id,
        ...(op === "lane.close" && typeof record(input)?.attempt === "string"
          ? { attempt: record(input)!.attempt }
          : {}),
      },
      caller: options.caller,
      context,
    } as const;
    shown = await lookup(request);
    if (!shown.ok) {
      if (offline(shown)) return { context, offline: true };
      const acquire = acquireById(catalog, op);
      const source = `${acquire?.op.split(".")[0]}.show`;
      if (!acquire || source === show) return { context };
      const subject = await lookup({
        ...request,
        requestId: randomUUID(),
        op: source,
        input: { id },
      });
      if (offline(subject)) return { context, offline: true };
      return subject.ok && !record(subject.result)?.lease
        ? { context, leaseMissing: true }
        : { context };
    }
  } catch {
    return { context };
  }
  const generation = record(record(shown.result)?.lease)?.generation;
  return typeof generation === "number"
    ? { context: { ...context, leaseGeneration: generation } }
    : { context, leaseMissing: true };
}

export function record(
  value: unknown,
): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}
