import { realpathSync, watch, type FSWatcher } from "node:fs";
import { nodeRunIsolation } from "../adapters/node-runtime/isolation.ts";
import { quoteDisplayText } from "../contract/display-text.ts";
import { ForgeFailure } from "../contract/failure.ts";
import { captureBlock, type CapturedBlock } from "../core/catalog/index.ts";
import { refuse } from "../core/trust/index.ts";
import type { ForgeError } from "../generated/types.ts";
import { blockCapture, resolveBlock, sourceFor } from "./capture.ts";

const MAX_EVENTS = 20;

export interface BlockDevInput {
  readonly path: string;
  readonly op?: string;
  readonly input?: Record<string, unknown>;
  readonly watch?: boolean;
  readonly debounceMs?: number;
  readonly maxReloads?: number;
}

export interface BlockDevEvent {
  readonly event: "reload";
  readonly reload: number;
  readonly ok: boolean;
  readonly digest?: string;
  readonly result?: unknown;
  readonly error?: ForgeError;
  readonly elapsedMs: number;
}

export interface BlockDevResult {
  readonly path: string;
  readonly reloads: number;
  readonly lastDigest: string | null;
  readonly events: readonly BlockDevEvent[];
}

export interface BlockDevHooks {
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: BlockDevEvent) => void;
  readonly onWatcher?: (watcher: FSWatcher) => void;
  readonly approve?: (
    folder: string,
    ask: string,
    displayAsk: string,
  ) => Promise<void>;
}

function toForgeError(error: unknown): ForgeError {
  if (error instanceof ForgeFailure) return error.error;
  return {
    code: "BLOCK_EXECUTION_FAILED",
    message: error instanceof Error ? error.message : String(error),
    retry: "never",
  };
}

function checkSchema(
  captured: CapturedBlock,
  schemaPath: string,
  value: unknown,
  code: "INPUT_INVALID" | "OUTPUT_INVALID",
): void {
  const problems = captured.problems(schemaPath, value, true);
  if (problems.length > 0)
    refuse(
      code,
      problems.map((p) => `${p.pointer || "/"}: ${p.message}`).join("; "),
    );
}

async function runOperation(
  captured: CapturedBlock,
  op: string,
  input: Record<string, unknown>,
  signal: AbortSignal,
): Promise<unknown> {
  const declaration = captured.manifest.operations[op];
  if (declaration === undefined)
    refuse("UNKNOWN_COMMAND", `Block does not declare operation "${op}"`);
  if (declaration.effects.length > 0)
    refuse(
      "GRANT_REQUIRED",
      `Dev mode grants no effects (${declaration.effects.join(", ")}); use block add, block admit, and config grant to run privileged operations`,
    );
  checkSchema(captured, declaration.input, input, "INPUT_INVALID");
  const opened = await nodeRunIsolation.open();
  if (!opened.ok) refuse("UNAVAILABLE", opened.unavailable.reason);
  const timeoutMs = declaration.timeoutMs ?? 5000;
  try {
    const raw = await opened.handle.value.run({
      source: captured.text(captured.manifest.entry),
      filename: captured.manifest.entry,
      operation: op,
      args: {
        input,
        config: {},
        services: {},
        signal,
        deadline: Date.now() + timeoutMs,
      },
      timeoutMs,
      deadline: Date.now() + timeoutMs,
      signal,
      encode: (value) => {
        const encoded = JSON.stringify(value);
        if (encoded === undefined)
          refuse("OUTPUT_INVALID", "Handler must return JSON");
        return encoded;
      },
      fail: (code, message) => refuse(code, message),
      settled: () => undefined,
    });
    const output: unknown =
      typeof raw === "string" ? (JSON.parse(raw) as unknown) : raw;
    checkSchema(captured, declaration.output, output, "OUTPUT_INVALID");
    return output;
  } finally {
    await opened.handle.close();
  }
}

export async function runBlockDev(
  root: string,
  input: BlockDevInput,
  hooks: BlockDevHooks = {},
): Promise<BlockDevResult> {
  const folder = resolveBlock(root, sourceFor(input.path));
  let resolved = folder;
  try {
    resolved = realpathSync.native(folder);
  } catch {
    resolved = folder;
  }
  if (input.op !== undefined) {
    const ask = (f: (text: string) => string) =>
      `Run block code in ${f(resolved)} with your own permissions, now and after each change, for operation ${f(input.op!)}. Dev mode keeps no state and writes no admission record.`;
    if (hooks.approve === undefined) refuse("APPROVAL_REQUIRED", ask(String));
    await hooks.approve(resolved, ask(String), ask(quoteDisplayText));
  }
  const debounceMs = input.debounceMs ?? 150;
  const maxReloads = input.maxReloads;
  const events: BlockDevEvent[] = [];
  let lastDigest: string | null = null;
  let lastFailed = false;
  let reloads = 0;
  let stopped = false;
  let watcher: FSWatcher | undefined;
  let debounce: ReturnType<typeof setTimeout> | undefined;
  let inflight: Promise<void> = Promise.resolve();
  let inflightController: AbortController | undefined;
  let finishWait: (() => void) | undefined;
  const donePromise = new Promise<void>((r) => (finishWait = r));
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    if (debounce !== undefined) clearTimeout(debounce);
    debounce = undefined;
    watcher?.close();
    watcher = undefined;
    inflightController?.abort(new Error("Dev session stopped"));
    finishWait?.();
  };
  const buildResult = (): BlockDevResult => ({
    path: input.path,
    reloads,
    lastDigest,
    events,
  });
  const emit = (event: BlockDevEvent): void => {
    events.push(event);
    if (events.length > MAX_EVENTS) events.shift();
    hooks.onEvent?.(event);
  };
  const runCycle = async (dedupe: boolean): Promise<void> => {
    if (stopped) return;
    const startedAt = Date.now();
    let captured: CapturedBlock | undefined;
    try {
      captured = captureBlock(folder, blockCapture);
      if (dedupe && !lastFailed && captured.digest === lastDigest) return;
      lastDigest = captured.digest;
      lastFailed = false;
      reloads += 1;
      const reload = reloads;
      const controller = new AbortController();
      inflightController = controller;
      const result =
        input.op === undefined
          ? undefined
          : await runOperation(
              captured,
              input.op,
              input.input ?? {},
              controller.signal,
            );
      if (inflightController === controller) inflightController = undefined;
      emit({
        event: "reload",
        reload,
        ok: true,
        digest: captured.digest,
        ...(result === undefined ? {} : { result }),
        elapsedMs: Math.max(0, Date.now() - startedAt),
      });
    } catch (error) {
      inflightController = undefined;
      if (
        stopped &&
        error instanceof Error &&
        error.message === "Dev session stopped"
      )
        return;
      lastFailed = true;
      reloads += 1;
      emit({
        event: "reload",
        reload: reloads,
        ok: false,
        ...(captured === undefined ? {} : { digest: captured.digest }),
        error: toForgeError(error),
        elapsedMs: Math.max(0, Date.now() - startedAt),
      });
    }
    if (maxReloads !== undefined && reloads >= maxReloads) stop();
  };
  const queueCycle = (dedupe: boolean): void => {
    inflight = inflight.then(() => runCycle(dedupe));
  };
  const onStop = (): void => stop();
  if (hooks.signal?.aborted) stop();
  hooks.signal?.addEventListener("abort", onStop, { once: true });
  process.once("SIGINT", onStop);
  process.once("SIGTERM", onStop);
  try {
    await runCycle(false);
    if (input.watch === false || stopped) return buildResult();
    watcher = watch(folder, { recursive: true }, () => {
      if (stopped) return;
      if (debounce !== undefined) clearTimeout(debounce);
      debounce = setTimeout(() => {
        debounce = undefined;
        queueCycle(true);
      }, debounceMs);
    });
    hooks.onWatcher?.(watcher);
    watcher.on("error", onStop);
    await donePromise;
  } finally {
    stop();
    await inflight;
    hooks.signal?.removeEventListener("abort", onStop);
    process.removeListener("SIGINT", onStop);
    process.removeListener("SIGTERM", onStop);
  }
  return buildResult();
}
