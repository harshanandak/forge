import {
  invocationDeadline,
  validateTimeout,
  TIMEOUT_BOUNDS,
} from "./deadline.ts";
import type { ClockPort } from "../../ports/clock.ts";
import { attends, spendAttendance, type Attendance } from "./attendance.ts";
import { InvocationServices, type FinalizerState } from "./services.ts";
import { bindContext } from "../../contract/context.ts";
import { ForgeFailure, foregroundRequired } from "../../contract/failure.ts";
import { boundWarnings } from "../../contract/warnings.ts";
import { inputError, formatConfigProblem } from "../../contract/input-error.ts";
import {
  parseUntrustedJson,
  DEFAULT_PARSE_LIMITS,
} from "../../contract/untrusted.ts";
import { validateInvocationRequest } from "../../generated/validators.ts";
import type {
  BoundContext,
  InvocationRequest,
  ResultEnvelope,
  ParseLimits,
  DocsRecords,
} from "../../generated/types.ts";
import { Catalog, codeFile, type CapturedBlock } from "../catalog/index.ts";
import type { ExternalProgramHost } from "../../ports/external-program.ts";
import type { ProcessPort } from "../../ports/process.ts";
import { externalProgram } from "./external.ts";
import { NewerStoreError } from "../state/migrations.ts";
import { TrustStore, refuse } from "../trust/index.ts";
import type { Handle, LifetimeProvider } from "../../ports/lifetime.ts";

export interface RuntimeLimits {
  readonly timeoutMs?: number;
  readonly maxOutputBytes: number;
  readonly parse: ParseLimits;
}

export const DEFAULT_RUNTIME_LIMITS: RuntimeLimits = {
  maxOutputBytes: 1_048_576,
  parse: DEFAULT_PARSE_LIMITS,
};

export type ServiceHandle = Handle<unknown> & {
  readonly strictFilesVerified?: boolean;
};

/** The one refusal of a dry run: this profile has no dry-run execution contract. */
export function refuseDryRun(): never {
  refuse("UNAVAILABLE", "this profile has no dry-run execution contract");
}

/** What the request checks resolved: the values `invoke` goes on to use. */
export interface Preflight {
  readonly request: InvocationRequest;
  readonly block: CapturedBlock;
  readonly operation: ReturnType<Catalog["resolve"]>["operation"];
  readonly config: unknown;
  readonly context: BoundContext;
}

function onlyPendingLockCleanup(error: unknown, depth = 0): boolean {
  if (depth >= 32) return false;
  if (error instanceof AggregateError)
    return (
      error.errors.length > 0 &&
      (error.errors as unknown[]).every((nested) =>
        onlyPendingLockCleanup(nested, depth + 1),
      )
    );
  return (
    error instanceof Error &&
    "code" in error &&
    error.code === "LOCK_CLEANUP_PENDING"
  );
}

type CleanupWarning = { readonly code: string; readonly message: string };
type ServiceCleanup = (
  succeeded: boolean,
) => Promise<CleanupWarning | undefined>;

export interface ServiceScope {
  readonly attended?: boolean;
  readonly onCleanup?: (cleanup: ServiceCleanup) => () => void;
  readonly authorizeFinalizer?: (state: FinalizerState, key: string) => void;
  readonly op: string;
  readonly effects: readonly string[];
  readonly checking?: boolean;
  readonly signal: AbortSignal;
  readonly deadline: number;
  readonly duringPrompt?: <T>(
    limit: number,
    read: () => Promise<T>,
  ) => Promise<T>;
  readonly deadlineNow?: () => number;
  readonly processContainment: "supervised" | "strict";
}

/** Value-or-Promise evaluation is supplied by the embedding through the L1 lifetime port. */
export interface RunIsolation {
  run(options: {
    readonly source: string;
    readonly filename: string;
    readonly operation: string;
    readonly args: unknown;
    readonly encode: (output: unknown) => string;
    readonly fail: typeof refuse;
    readonly timeoutMs: number;
    readonly signal: AbortSignal;
    readonly deadline: number;
    readonly remainingMs?: () => number;
    readonly settled: () => void;
  }): unknown;
}

export type RunIsolationPort = LifetimeProvider<RunIsolation, void>;

export interface RuntimeOptions {
  readonly clock?: ClockPort;
  readonly isolation?: RunIsolationPort;
  readonly external?: ExternalProgramHost;
  readonly limits?: Partial<RuntimeLimits>;
  readonly drainServicePreparation?: boolean;
  readonly redactInput?: boolean;
  readonly attendance?: Attendance | undefined;
  readonly observeFailure?: (error: unknown) => void;
  /** Constructs clients exposing only scope.effects, never block-wide grants.
   * The embedding owns capability enforcement and partial-open rollback.
   */
  readonly services?: (
    instance: string,
    context: BoundContext,
    scope: ServiceScope,
  ) => Promise<ServiceHandle>;
}

/** Bounded JSON encoding never calls getters or toJSON. Runs inside the same deadline as the handler. */
export function encodeOutput(value: unknown, limits: RuntimeLimits): string {
  let bytes = 0;
  let nodes = 0;
  const ancestors = new Set<object>();
  const parts: string[] = [];
  const append = (text: string): void => {
    bytes += Buffer.byteLength(text);
    if (bytes > limits.maxOutputBytes)
      refuse(
        "LIMIT_EXCEEDED",
        `output exceeds maxOutputBytes ${limits.maxOutputBytes}`,
      );
    parts.push(text);
  };
  const visit = (node: unknown, depth: number): void => {
    nodes++;
    if (nodes > limits.parse.maxNodes)
      refuse(
        "LIMIT_EXCEEDED",
        `output exceeds maxNodes ${limits.parse.maxNodes}`,
      );
    if (depth > limits.parse.maxDepth)
      refuse(
        "LIMIT_EXCEEDED",
        `output exceeds maxDepth ${limits.parse.maxDepth}`,
      );
    if (
      node === null ||
      typeof node === "boolean" ||
      (typeof node === "number" && Number.isFinite(node))
    ) {
      append(JSON.stringify(node));
      return;
    }
    if (typeof node === "string") {
      if (node.length > limits.parse.maxStringLength)
        refuse(
          "LIMIT_EXCEEDED",
          `output exceeds maxStringLength ${limits.parse.maxStringLength}`,
        );
      if (node.length > limits.maxOutputBytes)
        refuse(
          "LIMIT_EXCEEDED",
          `output exceeds maxOutputBytes ${limits.maxOutputBytes}`,
        );
      append(JSON.stringify(node));
      return;
    }
    if (typeof node !== "object")
      refuse("OUTPUT_INVALID", "handler must return JSON data");
    if (ancestors.has(node)) refuse("OUTPUT_INVALID", "cyclic handler output");
    ancestors.add(node);
    const array = Array.isArray(node);
    const prototype: unknown = Object.getPrototypeOf(node);
    if (
      !array &&
      prototype !== null &&
      Object.getPrototypeOf(prototype) !== null
    )
      refuse("OUTPUT_INVALID", "output objects must be plain JSON records");
    if (array && node.length + nodes > limits.parse.maxNodes)
      refuse(
        "LIMIT_EXCEEDED",
        `output exceeds maxNodes ${limits.parse.maxNodes}`,
      );
    const keys = array
      ? Array.from({ length: node.length }, (_, i) => String(i))
      : Object.keys(node);
    if (keys.length + nodes > limits.parse.maxNodes)
      refuse(
        "LIMIT_EXCEEDED",
        `output exceeds maxNodes ${limits.parse.maxNodes}`,
      );
    append(array ? "[" : "{");
    keys.forEach((key, index) => {
      const descriptor = Object.getOwnPropertyDescriptor(node, key);
      if (descriptor === undefined || !("value" in descriptor))
        refuse(
          "OUTPUT_INVALID",
          "output accessors and sparse arrays are refused",
        );
      if (index > 0) append(",");
      if (!array) {
        if (key.length > limits.parse.maxStringLength)
          refuse("LIMIT_EXCEEDED", "output exceeds maxStringLength");
        append(JSON.stringify(key));
        append(":");
      }
      visit(descriptor.value, depth + 1);
    });
    append(array ? "]" : "}");
    ancestors.delete(node);
  };
  visit(value, 0);
  return parts.join("");
}

function freezeData(value: unknown): unknown {
  if (typeof value === "object" && value !== null) {
    for (const child of Object.values(value)) freezeData(child);
    Object.freeze(value);
  }
  return value;
}

function errorCause(error: unknown): Record<string, string> {
  const read = (value: unknown, key: string, depth = 0): unknown => {
    if (
      depth > 3 ||
      value === null ||
      (typeof value !== "object" && typeof value !== "function")
    )
      return undefined;
    try {
      const property = Object.getOwnPropertyDescriptor(value, key);
      if (property) return "value" in property ? property.value : undefined;
      return read(Object.getPrototypeOf(value), key, depth + 1);
    } catch {
      /* Diagnostics must not replace the original failure. */
    }
    return undefined;
  };
  // The evaluator wraps errors from another realm in a host Error.
  const message = read(error, "message");
  if (message === "Block execution failed" || message === "Invocation failed")
    error = read(error, "cause") ?? error;
  const clip = (text: string): string =>
    Buffer.from(text)
      .subarray(0, 200)
      .toString("utf8")
      .replace(/\uFFFD$/, "");
  const name = read(read(error, "constructor"), "name");
  const cause: Record<string, string> = {
    name: typeof name === "string" && name ? clip(name) : "Error",
  };
  const code = read(error, "code");
  if (typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code))
    cause.code = code;
  const syscall = read(error, "syscall");
  if (typeof syscall === "string" && /^[a-z_]{1,40}$/.test(syscall))
    cause.syscall = syscall;
  return cause;
}

/** The refusals a person can repair; every other failure is a FAIL. */
const INCOMPLETE_CODES: ReadonlySet<string> = new Set([
  "ADMISSION_REQUIRED",
  "GRANT_REQUIRED",
  "LIMIT_EXCEEDED",
  "CONTAINMENT_UNAVAILABLE",
  "PROCESS_LIMIT_EXCEEDED",
  "PROVIDER_MISSING",
]);

/**
 * The one envelope for a call that failed: the status choice and the retry rule. A call that has not
 * `started` keeps the failure's own retry, except a timeout, which is never retried; `timeout` words
 * an INVOCATION_TIMEOUT only.
 */
export function failureEnvelope(
  request: InvocationRequest | undefined,
  error: unknown,
  started = false,
  timeout?: () => string | undefined,
): ResultEnvelope {
  const failure =
    error instanceof ForgeFailure || error instanceof NewerStoreError
      ? error.error
      : {
          code: "BLOCK_EXECUTION_FAILED",
          message: "block execution failed",
          retry: "never" as const,
          observed: { cause: errorCause(error) },
        };
  const message =
    failure.code === "INVOCATION_TIMEOUT" ? timeout?.() : undefined;
  return {
    ok: false,
    ...(request === undefined ? {} : { op: request.op }),
    status: INCOMPLETE_CODES.has(failure.code) ? "INCOMPLETE" : "FAIL",
    error: {
      ...failure,
      ...(request &&
      !failure.repair &&
      (failure.code === "BLOCK_EXECUTION_FAILED" ||
        failure.code === "INPUT_INVALID" ||
        failure.code === "CONTEXT_MISSING")
        ? {
            repair: `Run forge catalog describe ${request.op} to check the input and required context.`,
          }
        : {}),
      ...(message === undefined ? {} : { message }),
      retry: started
        ? "reconcile_first"
        : failure.code === "INVOCATION_TIMEOUT"
          ? "never"
          : failure.retry,
    },
    warnings: [],
  };
}

/** One shared API for all transports. The trusted profile is trusted code, never a security sandbox. */
export class Runtime {
  readonly #catalog: Catalog;
  readonly #trust: TrustStore;
  readonly #options: RuntimeOptions;
  readonly #limits: RuntimeLimits;

  constructor(
    catalog: Catalog,
    trust: TrustStore,
    options: RuntimeOptions = {},
  ) {
    this.#catalog = catalog;
    this.#trust = trust;
    this.#options = options;
    this.#limits = Object.freeze({
      ...DEFAULT_RUNTIME_LIMITS,
      ...options.limits,
      parse: Object.freeze({
        ...(options.limits?.parse ?? DEFAULT_RUNTIME_LIMITS.parse),
      }),
    });
    if (this.#limits.timeoutMs !== undefined)
      validateTimeout(this.#limits.timeoutMs);
    const parse = this.#limits.parse;
    for (const limit of [
      this.#limits.maxOutputBytes,
      parse.maxBytes,
      parse.maxDepth,
      parse.maxNodes,
      parse.maxStringLength,
    ]) {
      if (!Number.isSafeInteger(limit) || limit <= 0)
        refuse("INPUT_INVALID", "limits must be positive safe integers");
    }
  }

  /** Shipped blocks are trusted by installing the package; other bytes need human admission and grants. */
  #checkTrust(block: CapturedBlock, effects: readonly string[]): void {
    if (!block.shipped) this.#trust.check(block.digest, effects);
  }

  async invokeText(
    text: string | Uint8Array,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<ResultEnvelope> {
    const parsed = parseUntrustedJson(text, this.#limits.parse);
    if (!parsed.ok)
      return { ok: false, status: "FAIL", error: parsed.error, warnings: [] };
    return this.invoke(parsed.value, options);
  }

  /** The request checks `invoke` makes first. It opens nothing; `accepted` sees the request once it is valid. */
  preflight(
    value: unknown,
    accepted?: (request: InvocationRequest) => void,
  ): Preflight {
    const checked = validateInvocationRequest(value);
    if (!checked.ok) refuse("INPUT_INVALID", "invalid invocation request");
    const request = checked.value;
    accepted?.(request);
    const { block, operation } = this.#catalog.resolve(request.op);
    const declaration = operation.declaration;
    if (declaration.foregroundOnly && !attends(this.#options.attendance, value))
      throw new ForgeFailure(foregroundRequired);
    if (!declaration.callers.includes(request.caller))
      refuse("GRANT_REQUIRED", "caller is not permitted");
    if (request.dryRun === true) refuseDryRun();
    const bound = bindContext(declaration, request.context);
    if (!bound.ok) throw new ForgeFailure(bound.error);
    const problems = block.problems(
      declaration.input,
      request.input,
      this.#options.redactInput ? "redacted" : true,
    );
    if (problems.length > 0) {
      const docs = JSON.parse(block.text(block.manifest.docs)) as DocsRecords;
      throw new ForgeFailure(
        inputError(
          request.op,
          problems,
          docs.operations?.[operation.declaredOp],
          block.resolvedSchema(declaration.input) as Record<string, unknown>,
          declaration.args,
        ),
      );
    }
    const config =
      this.#catalog.config.blocks[operation.instance]?.config ?? {};
    if (
      block.manifest.configSchema !== undefined &&
      !block.validate(block.manifest.configSchema, config)
    )
      refuse("INPUT_INVALID", "config does not match block schema");
    this.#checkTrust(block, declaration.effects);
    return { request, block, operation, config, context: bound.context };
  }

  deadline(
    operation: Preflight["operation"],
    clock: ClockPort = this.#options.clock ?? { now: () => Date.now() },
    expiry: number = Infinity,
  ): ReturnType<typeof invocationDeadline> & {
    readonly preparationTimeoutMs: number;
    message(started?: boolean): string;
  } {
    const budget = invocationDeadline(
      {
        declared: operation.declaration.timeoutMs,
        configured:
          this.#catalog.config.blocks[operation.instance]?.operationTimeouts?.[
            operation.declaredOp
          ],
        host: this.#catalog.config.runtime?.timeoutMs,
        embedding: this.#limits.timeoutMs,
      },
      clock,
      expiry,
    );
    const preparationTimeoutMs = Math.min(
      this.#catalog.config.runtime?.timeoutMs ?? TIMEOUT_BOUNDS.maximum,
      this.#limits.timeoutMs ?? TIMEOUT_BOUNDS.maximum,
    );
    const message = (handlerDeadlineStarted = true) => {
      const host = this.#catalog.config.runtime?.timeoutMs;
      const embedding = this.#limits.timeoutMs;
      const value = handlerDeadlineStarted
        ? budget.timeoutMs
        : preparationTimeoutMs;
      if (!handlerDeadlineStarted && host !== value && embedding !== value)
        return formatConfigProblem(
          `blocks.${operation.instance}.operationTimeouts["${operation.declaredOp}"]`,
          "Invocation host preparation deadline expired: configured operation and command timeouts add up to more than Node's largest supported timer (2147483647 ms, about 24.8 days)",
          `lower blocks.${operation.instance}.operationTimeouts["${operation.declaredOp}"] or blocks.${operation.instance}.config.timeoutMs`,
        );
      const key =
        host === value
          ? "runtime.timeoutMs"
          : embedding === value
            ? "RuntimeOptions.limits.timeoutMs"
            : `blocks.${operation.instance}.operationTimeouts["${operation.declaredOp}"]`;
      return formatConfigProblem(
        key,
        `Invocation ${handlerDeadlineStarted ? "operation" : "host preparation"} deadline expired: ${key} (${value / 1000} s)`,
        `increase ${key} to more than ${value / 1000} s`,
        embedding === value ? "embedding host" : ".forge/config.yaml",
      );
    };
    return { ...budget, preparationTimeoutMs, message };
  }

  /** Parsed values from embeddings are trusted objects; outside text uses invokeText. */
  async invoke(
    value: unknown,
    options: {
      readonly signal?: AbortSignal;
      readonly check?: boolean;
      readonly deadline?: ClockPort & { readonly expiresAt: number };
    } = {},
  ): Promise<ResultEnvelope> {
    const checking = options.check === true;
    const cleanups = new Set<ServiceCleanup>();
    let invocation: InvocationServices | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancel: (() => void) | undefined;
    let handle: ServiceHandle | undefined;
    let request: InvocationRequest | undefined;
    let started = false;
    let handlerDeadlineStarted = false;
    let timeoutMessage: (() => string) | undefined;
    let result: ResultEnvelope;
    let failure: unknown;
    let lateCleanupFailed = false;
    let replyBuilt = false;
    const recordLateCleanupFailure = (error: unknown): void => {
      if (!replyBuilt) {
        lateCleanupFailed = true;
        return;
      }
      try {
        this.#options.observeFailure?.(error);
      } catch (observerFailure) {
        void observerFailure;
      }
    };
    const inherited = options.deadline;
    const clock = inherited ?? this.#options.clock ?? { now: () => Date.now() };
    const expiry = inherited?.expiresAt ?? Infinity;
    try {
      let flight: Preflight;
      try {
        flight = this.preflight(value, (valid) => (request = valid));
      } finally {
        spendAttendance(this.#options.attendance);
      }
      request = flight.request;
      if (inherited && !Number.isFinite(expiry))
        refuse("INPUT_INVALID", "Invocation deadline must be finite");
      const { block, operation, config } = flight;
      const declaration = operation.declaration;
      const program = block.manifest.external && this.#options.external;
      if (block.manifest.external && (checking || !program))
        refuse(
          "PROVIDER_MISSING",
          "this host cannot run blocks that are separate programs",
        );
      if (
        this.#catalog.bindings(operation.instance).length > 0 &&
        this.#options.services === undefined
      )
        refuse("PROVIDER_MISSING", "bound clients need a service provider");
      const budget = this.deadline(operation, clock, expiry);
      const { preparationTimeoutMs } = budget;
      timeoutMessage = () => budget.message(handlerDeadlineStarted);
      invocation = new InvocationServices(
        Math.min(clock.now() + preparationTimeoutMs, expiry),
        () => {
          this.#checkTrust(block, declaration.effects);
        },
        declaration.processContainment === "strict",
        clock,
        this.#limits.parse,
      );
      const scope = invocation;
      cancel = () =>
        scope.controller.abort(
          new ForgeFailure({
            code: "INVOCATION_CANCELLED",
            message: "Invocation cancelled",
            retry: "reconcile_first",
          }),
        );
      options.signal?.addEventListener("abort", cancel, { once: true });
      if (options.signal?.aborted) cancel();
      const armDeadline = (timeoutMs: number): void => {
        if (timer !== undefined) clearTimeout(timer);
        timer = setTimeout(
          () =>
            scope.controller.abort(
              new ForgeFailure({
                code: "INVOCATION_TIMEOUT",
                message: "Invocation deadline exceeded",
                retry: "reconcile_first",
              }),
            ),
          timeoutMs,
        );
      };
      const duringPrompt = async <T>(limit: number, read: () => Promise<T>) => {
        const original = scope.deadline;
        const begin = clock.now();
        const setBound = (deadline: number) => {
          scope.startHandler(Math.min(deadline, expiry));
          armDeadline(
            Math.max(
              1,
              Math.min(TIMEOUT_BOUNDS.maximum, Math.ceil(scope.remainingMs())),
            ),
          );
        };
        setBound(original + limit);
        try {
          return await read();
        } finally {
          const elapsed = Math.max(0, clock.now() - begin);
          setBound(original + Math.min(limit, elapsed));
          scope.check();
        }
      };
      armDeadline(
        inherited
          ? Math.max(1, Math.ceil(scope.remainingMs()))
          : preparationTimeoutMs,
      );
      scope.check();
      handle = await scope.wait(
        Promise.resolve(
          this.#options.services?.(
            operation.instance,
            flight.context,
            Object.freeze({
              duringPrompt,
              onCleanup: (cleanup: ServiceCleanup) => {
                cleanups.add(cleanup);
                return () => {
                  cleanups.delete(cleanup);
                };
              },
              authorizeFinalizer: (state: FinalizerState, key: string) =>
                scope.authorizeFinalizer(state, key),
              op: request.op,
              ...(declaration.foregroundOnly &&
                request.caller === "human" && { attended: true }),
              effects: Object.freeze(checking ? [] : [...declaration.effects]),
              checking,
              signal: scope.controller.signal,
              get deadline() {
                return scope.deadline;
              },
              ...(inherited && { deadlineNow: () => inherited.now() }),
              processContainment:
                declaration.processContainment ?? "supervised",
            }),
          ),
        ),
        async (late) => {
          if (late?.ownership !== "owned") return;
          try {
            await late.close();
          } catch (error) {
            recordLateCleanupFailure(error);
          }
        },
        this.#options.drainServicePreparation,
      );
      const guarded = program
        ? [handle?.value, program.process]
        : handle?.value;
      await scope.prepare(guarded, handle?.strictFilesVerified);
      scope.check();
      // Opening clients may yield; trust must still hold immediately before execution.
      this.#checkTrust(block, declaration.effects);
      const isolation = program
        ? externalProgram(block, operation.declaredOp, this.#limits, {
            ...program,
            process: scope.wrap(program.process) as ProcessPort,
          })
        : this.#options.isolation;
      if (isolation === undefined)
        refuse("PROVIDER_MISSING", "execution needs an isolation provider");
      const opened = await scope.wait(isolation.open(), async (late) => {
        if (!late.ok) return;
        try {
          await late.handle.close();
        } catch (error) {
          recordLateCleanupFailure(error);
        }
      });
      if (!opened.ok) refuse("PROVIDER_MISSING", opened.unavailable.reason);
      let encoded: unknown;
      try {
        // Host preparation has its own ceiling; the handler receives its whole declared budget.
        const handlerStartedAt = clock.now();
        scope.startHandler(
          Math.min(handlerStartedAt + budget.remaining(), expiry),
        );
        handlerDeadlineStarted = true;
        armDeadline(
          Math.max(TIMEOUT_BOUNDS.minimum, Math.ceil(scope.remainingMs())),
        );
        // Opening the evaluator may yield too; admission must still be current.
        this.#checkTrust(block, declaration.effects);
        scope.check();
        started = true;
        const evaluationDeadline = inherited
          ? Date.now() + Math.max(0, scope.remainingMs())
          : scope.deadline;
        encoded = await scope.wait(
          Promise.resolve(
            opened.handle.value.run({
              source: block.text(codeFile(block.manifest)),
              filename: codeFile(block.manifest),
              operation: checking
                ? `${operation.declaredOp}#check`
                : operation.declaredOp,
              args: Object.freeze({
                input: freezeData(structuredClone(request.input)),
                config: freezeData(structuredClone(config)),
                services: scope.wrap(handle?.value ?? Object.freeze({})),
                signal: scope.controller.signal,
                deadline: evaluationDeadline,
              }),
              encode: (output: unknown) => encodeOutput(output, this.#limits),
              fail: refuse,
              timeoutMs: Math.max(1, Math.floor(scope.remainingMs())),
              deadline: evaluationDeadline,
              remainingMs: () => scope.remainingMs(),
              signal: scope.controller.signal,
              settled: () => scope.expire(),
            }),
          ),
        );
        if (scope.remainingMs() <= 0)
          refuse("INVOCATION_TIMEOUT", "Invocation deadline exceeded");
      } finally {
        scope.stop();
        await opened.handle.close();
      }
      if (typeof encoded !== "string")
        refuse("OUTPUT_INVALID", "missing JSON output");
      const parsed = parseUntrustedJson(encoded, {
        ...this.#limits.parse,
        maxBytes: this.#limits.maxOutputBytes,
      });
      if (!parsed.ok) throw new ForgeFailure(parsed.error);
      if (!block.validate(declaration.output, parsed.value))
        refuse("OUTPUT_INVALID", "output does not match operation schema");
      this.#checkTrust(block, declaration.effects);
      result = {
        ok: true,
        op: request.op,
        status: "OK",
        result: parsed.value,
        warnings: [],
      };
    } catch (error) {
      const rejectedBeforeService =
        error instanceof ForgeFailure &&
        (error.error.code === "INPUT_INVALID" ||
          error.error.code === "CONTEXT_MISSING") &&
        error.error.retry === "never" &&
        invocation?.serviceAccessed === false;
      result = failureEnvelope(
        request,
        error,
        started && !rejectedBeforeService,
        () =>
          timeoutMessage &&
          invocation !== undefined &&
          !inherited &&
          invocation.remainingMs() <= 0
            ? timeoutMessage()
            : undefined,
      );
      failure = error;
    }
    if (timer !== undefined) clearTimeout(timer);
    if (cancel) options.signal?.removeEventListener("abort", cancel);
    invocation?.stop();
    let processCleanupFailed = false;
    try {
      await invocation?.drain();
    } catch (error) {
      failure = error;
      processCleanupFailed = true;
    }
    const cleanupWarnings = await Promise.all(
      Array.from(cleanups, async (cleanup) => {
        try {
          return await cleanup(result.ok);
        } catch {
          return {
            code: "SERVICE_CLEANUP_FAILED",
            message: "owned service cleanup failed",
          };
        }
      }),
    );
    let serviceCleanupFailed = false;
    let lockCleanupPending = false;
    try {
      if (handle?.ownership === "owned") await handle.close();
    } catch (error) {
      if (onlyPendingLockCleanup(error)) lockCleanupPending = true;
      else {
        failure = error;
        serviceCleanupFailed = true;
        result = {
          ok: false,
          ...(request === undefined ? {} : { op: request.op }),
          status: "INCOMPLETE",
          error: {
            code: "INTERNAL",
            message: "owned service cleanup failed",
            retry: "reconcile_first",
          },
          warnings: [],
        };
      }
    }
    if (processCleanupFailed && !serviceCleanupFailed)
      result = {
        ok: false,
        ...(request === undefined ? {} : { op: request.op }),
        status: "INCOMPLETE",
        error: {
          code: "PROCESS_CLEANUP_FAILED",
          message: "The process tree could not be confirmed stopped",
          retry: "reconcile_first",
        },
        warnings: [],
      };
    replyBuilt = true;
    result = {
      ...result,
      warnings: boundWarnings([
        ...result.warnings,
        ...(lockCleanupPending || lateCleanupFailed
          ? [
              {
                code: "SERVICE_CLEANUP_FAILED",
                message: "owned service cleanup failed",
              },
            ]
          : []),
        ...cleanupWarnings.filter((warning) => warning !== undefined),
        ...(invocation?.warnings() ?? []),
      ]),
    };
    const processes = result.ok ? undefined : invocation?.diagnostics();
    if (processes && !result.ok) {
      const candidate = {
        ...result,
        error: {
          ...result.error,
          observed: {
            ...(result.error.observed === undefined
              ? {}
              : { previous: result.error.observed }),
            processes,
          },
        },
      };
      try {
        // Include the whole envelope, escaping and pre-existing diagnostics in the budget.
        const encoded = encodeOutput(candidate, this.#limits);
        const parsed = parseUntrustedJson(encoded, this.#limits.parse);
        if (parsed.ok) result = freezeData(parsed.value) as ResultEnvelope;
      } catch {
        // No room for optional evidence: preserve the original failure unchanged.
      }
    }
    if (!result.ok) {
      try {
        this.#options.observeFailure?.(failure);
      } catch (observerFailure) {
        void observerFailure;
      }
    }
    return result;
  }
}
