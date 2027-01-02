import {
  watchDirectory,
  watchFolderName,
  folderGone,
  folderStamp,
} from "../adapters/fs/index.ts";
import { nodeRunIsolation } from "../adapters/node-runtime/isolation.ts";
import { quoteDisplayText } from "../contract/display-text.ts";
import { ForgeFailure, foregroundRequired } from "../contract/failure.ts";
import { codeFile, type CapturedBlock } from "../core/catalog/index.ts";
import { refuse } from "../core/trust/index.ts";
import type { ForgeError } from "../generated/types.ts";
import { checkBlockDocs } from "./block-docs.ts";
import {
  captureOutsideBlock,
  resolveConfiguredBlock,
  sourceFor,
} from "./capture.ts";
import { dispatch } from "../surface/dispatch.ts";
import type { SurfaceCatalog } from "../surface/catalog.ts";
import { daemonDeviceRoot } from "./daemon-protocol.ts";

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
  readonly catalog?: SurfaceCatalog;
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: BlockDevEvent) => void;
  readonly onWatcher?: (
    watcher: ReturnType<typeof watchDirectory>,
    parent: ReturnType<typeof watchFolderName>,
  ) => void;
  readonly approve?: (
    folder: string,
    ask: string,
    displayAsk: string,
  ) => Promise<void>;
}

function toForgeError(
  error: unknown,
  folder: string,
  path: string,
): ForgeError {
  const hide = (text: string) => text.replaceAll(folder, path);
  if (error instanceof ForgeFailure)
    return { ...error.error, message: hide(error.error.message) };
  return {
    code: "BLOCK_EXECUTION_FAILED",
    message: hide(error instanceof Error ? error.message : String(error)),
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
  if (declaration.foregroundOnly) throw new ForgeFailure(foregroundRequired);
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
      source: captured.text(codeFile(captured.manifest)),
      filename: codeFile(captured.manifest),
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
  const folder = resolveConfiguredBlock(root, sourceFor(input.path));
  if (input.op !== undefined) {
    const ask = (f: (text: string) => string) =>
      `Run block code in ${f(folder)} with your own permissions, now and after each change, for operation ${f(input.op!)}. Dev mode keeps no state and writes no admission record.`;
    if (hooks.approve === undefined) refuse("APPROVAL_REQUIRED", ask(String));
    await hooks.approve(folder, ask(String), ask(quoteDisplayText));
  }
  const standalone =
    input.op === undefined && !hooks.catalog
      ? await (
          await import("./index.ts")
        ).createAssembly({ root, deviceRoot: daemonDeviceRoot(process.env) })
      : undefined;
  const check = async () => {
    const checked = await dispatch(
      hooks.catalog ?? standalone!.catalog,
      "block.check",
      { path: input.path },
      { caller: "human" },
    );
    if (!checked.ok) throw new ForgeFailure(checked.error);
    return (checked.result as { digest: string }).digest;
  };
  const debounceMs = input.debounceMs ?? 150;
  const maxReloads = input.maxReloads;
  const events: BlockDevEvent[] = [];
  let lastDigest: string | null = null;
  let lastFailed = false;
  let reloads = 0;
  let stopped = false;
  let watcher: ReturnType<typeof watchDirectory> | undefined;
  let parent: typeof watcher;
  let reattach = false;
  let lastStamp: string | undefined;
  let stamped = false;
  let cycling = false;
  let presence: ReturnType<typeof setInterval> | undefined;
  let debounce: ReturnType<typeof setTimeout> | undefined;

  let inflightController: AbortController | undefined;
  let finishWait: (() => void) | undefined;
  const donePromise = new Promise<void>((r) => (finishWait = r));
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearInterval(presence);
    if (debounce !== undefined) clearTimeout(debounce);
    debounce = undefined;
    parent?.close();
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
    cycling = true;
    const startedAt = Date.now();
    let captured: CapturedBlock | undefined;
    try {
      if (watcher && debounce === undefined && folderGone(folder)) {
        stop();
        reloads += 1;
        emit({
          event: "reload",
          reload: reloads,
          ok: false,
          error: {
            code: "UNAVAILABLE",
            message: "Watched block folder was removed. Dev session ended.",
            retry: "never",
          },
          elapsedMs: 0,
        });
        return;
      }
      if (reattach && !folderGone(folder)) {
        watcher?.close();
        watcher = watchDirectory(folder, changed).on("error", folderChanged);
        reattach = false;
      }
      if (watcher) {
        lastStamp = folderStamp(folder);
        stamped = true;
      }
      if (input.op !== undefined) {
        captured = captureOutsideBlock(root, sourceFor(input.path), folder);
        const { docs, operations } = captured.manifest;
        checkBlockDocs(captured.text(docs), Object.keys(operations), docs);
      }
      const digest = captured?.digest ?? (await check());
      if (dedupe && !lastFailed && digest === lastDigest) return;
      lastDigest = digest;
      lastFailed = false;
      const controller = new AbortController();
      inflightController = controller;
      const result =
        input.op === undefined
          ? undefined
          : await runOperation(
              captured!,
              input.op,
              input.input ?? {},
              controller.signal,
            );
      if (inflightController === controller) inflightController = undefined;
      reloads += 1;
      emit({
        event: "reload",
        reload: reloads,
        ok: true,
        digest,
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
        error: toForgeError(error, folder, input.path),
        elapsedMs: Math.max(0, Date.now() - startedAt),
      });
    } finally {
      cycling = false;
    }
    if (maxReloads !== undefined && reloads >= maxReloads) stop();
  };
  const queueCycle = cycleQueue(runCycle);
  const onStop = (): void => stop();
  if (hooks.signal?.aborted) stop();
  hooks.signal?.addEventListener("abort", onStop, { once: true });
  process.once("SIGINT", onStop);
  process.once("SIGTERM", onStop);
  function changed() {
    if (stopped) return;
    if (debounce !== undefined && folderGone(folder)) return;
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      debounce = undefined;
      void queueCycle(true);
    }, debounceMs);
  }
  function folderChanged() {
    reattach = true;
    changed();
  }
  try {
    if (input.watch !== false && !stopped) {
      presence = setInterval(() => {
        if (debounce !== undefined || cycling) return;
        if (folderGone(folder)) folderChanged();
        else if (stamped) {
          const current = folderStamp(folder);
          if (current !== undefined && current !== lastStamp) changed();
        }
      }, 250);
      parent = watchFolderName(folder, folderChanged).on("error", onStop);
      watcher = watchDirectory(folder, changed).on("error", folderChanged);
    }
    await queueCycle(false);
    if (!watcher || stopped) return buildResult();
    hooks.onWatcher?.(watcher, parent!);
    await donePromise;
  } finally {
    stop();
    await queueCycle();
    hooks.signal?.removeEventListener("abort", onStop);
    process.removeListener("SIGINT", onStop);
    process.removeListener("SIGTERM", onStop);
    await standalone?.close();
  }
  return buildResult();
}

export function cycleQueue(
  run: (dedupe: boolean) => Promise<void>,
): (dedupe?: boolean) => Promise<void> {
  let inflight = Promise.resolve();
  let pending = false;
  return (dedupe?: boolean) => {
    if (pending || dedupe === undefined) return inflight;
    pending = true;
    inflight = inflight.then(() => {
      pending = false;
      return run(dedupe);
    });
    return inflight;
  };
}
