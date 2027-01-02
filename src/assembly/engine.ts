import { shippedOperationDeclarations } from "./capture.ts";
import { onAbort } from "../contract/abort.ts";
import { readGlobalFlags } from "../contract/command-line.ts";
import { Writable } from "node:stream";
import { checkoutLayout } from "../adapters/vcs-git/index.ts";
import type { OperationDeclaration } from "../generated/types.ts";
import { runCommand } from "../surface/command.ts";
import { inputStdinIndex } from "../surface/stdin-input.ts";
import { formerTarget, type SurfaceCatalog } from "../surface/catalog.ts";
import { commandFailure, localCommandOptions } from "./command.ts";
import { createHash } from "node:crypto";
import { entryKind } from "../adapters/fs/index.ts";
import { join, resolve } from "node:path";
import { deviceRootOverride } from "../adapters/fs/private-location.ts";
import { fullyAbsolute } from "./resolve-outside.ts";
import { storeCaller } from "../adapters/store-sqlite/caller.ts";
import { withCallerResolution } from "../adapters/process/resolve.ts";
import { ForgeFailure } from "../contract/failure.ts";
import { createAssembly, type Assembly } from "./index.ts";

export interface EngineCall {
  readonly signal?: AbortSignal;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

export type EngineReply =
  | {
      readonly v: 1;
      readonly kind: "done";
      readonly exitCode: number;
      readonly stdout: string;
    }
  | { readonly v: 1; readonly kind: "decline"; readonly reason: string };

export const ENGINE_WORKSPACE_LIMIT = 12;
const WORKSPACE_CALLER_LIMIT = 8;
const DECLINED_MESSAGE = "Not served by the warm engine.";

export interface ForgeEngine {
  run(call: EngineCall): Promise<EngineReply>;
  close(): Promise<void>;
}

export function servesWarm(declaration: OperationDeclaration): boolean {
  return (
    declaration.effects.length === 0 &&
    declaration.context !== "leased" &&
    declaration.foregroundOnly !== true
  );
}

function capture(): { readonly stream: Writable; text(): string } {
  const chunks: Buffer[] = [];
  return {
    stream: new Writable({
      write(chunk: Buffer | string, _encoding, done) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        done();
      },
    }),
    text: () => Buffer.concat(chunks).toString("utf8"),
  };
}

export function readOnlyCatalog(
  catalog: SurfaceCatalog,
  declined: (op: string) => void,
): SurfaceCatalog {
  const listed = new Map<string, OperationDeclaration>();
  return {
    ...catalog,
    list(requestedOp) {
      const entries = catalog.list(requestedOp);
      if (requestedOp && formerTarget(entries, requestedOp)) {
        declined(`former:${requestedOp}`);
        throw new ForgeFailure({
          code: "UNAVAILABLE",
          message: DECLINED_MESSAGE,
          retry: "never",
        });
      }
      for (const entry of entries) listed.set(entry.op, entry.declaration);
      return entries;
    },
    invoke(request, signal, options) {
      const declaration =
        listed.get(request.op) ??
        catalog.list(request.op).find((entry) => entry.op === request.op)
          ?.declaration;
      const watch =
        request.op === "project.status" &&
        typeof request.input === "object" &&
        request.input !== null &&
        "watch" in request.input &&
        request.input.watch === true;
      if (watch || declaration === undefined || !servesWarm(declaration)) {
        declined(watch ? "foreground" : `writes:${request.op}`);
        return Promise.resolve({
          ok: false,
          op: request.op,
          status: "FAIL",
          error: {
            code: "UNAVAILABLE",
            message: DECLINED_MESSAGE,
            retry: "never",
          },
          warnings: [],
        });
      }
      return catalog.invoke(request, signal, options);
    },
  };
}

export function engineWorkspaceKey(
  root: string,
  deviceRoot: string,
  env: Readonly<Record<string, string>>,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        root,
        deviceRoot,
        checkoutLayout(root),
        Object.keys(env)
          .sort()
          .map((name) => [name, env[name]]),
      ]),
    )
    .digest("hex");
}

function shippedOperations() {
  const operations = new Map<string, string>();
  const shorthand = new Map<string, string>();
  for (const [op, declaration] of shippedOperationDeclarations()) {
    const reason =
      declaration.context === "leased"
        ? "leased"
        : servesWarm(declaration)
          ? ""
          : `writes:${op}`;
    for (const name of [
      op,
      declaration.cli ?? op,
      ...(declaration.formerly ?? []),
    ])
      operations.set(name, reason);
    if (declaration.shorthand) shorthand.set(op.split(".")[0]!, reason);
  }
  return (argv: readonly string[]) => {
    const { tokens, help } = readGlobalFlags(argv);
    const first = tokens[0];
    if (first === "--mcp" || first === "--hook") return "stdio";
    if (inputStdinIndex(argv) !== undefined) return "stdin";
    if (help || !first) return;
    let name = first;
    for (const token of tokens.slice(1)) {
      if (operations.has(name)) break;
      if (token.startsWith("-")) break;
      name += "." + token;
    }
    return (
      operations.get(name) ?? (tokens[1] ? shorthand.get(first) : undefined)
    );
  };
}

export function createForgeEngine(
  limit: number = ENGINE_WORKSPACE_LIMIT,
  ready: Promise<void> = Promise.resolve(),
  open: typeof createAssembly = (options) => createAssembly(options),
  deadline: () => AbortSignal = () => AbortSignal.timeout(1000),
): ForgeEngine {
  interface Workspace {
    users: number;
    links: number;
    pending: Set<() => Promise<() => void>>;
    tail: Promise<void>;
    assembly?: Assembly;
  }
  const workspaces = new Map<string, Workspace>();
  const declineReason = shippedOperations();
  let closing: Promise<void> | undefined;

  function acquire(key: string): Workspace | undefined {
    let entry = workspaces.get(key);
    if (entry && entry.users >= WORKSPACE_CALLER_LIMIT) return;
    if (entry) workspaces.delete(key);
    else {
      let tail = ready;
      if (workspaces.size >= limit) {
        const idle = [...workspaces].find(([, slot]) => !slot.users);
        if (!idle) return;
        workspaces.delete(idle[0]);
        tail = idle[1].tail
          .then(() => idle[1].assembly?.close())
          .catch(() => undefined);
      }
      entry = { users: 0, links: 0, pending: new Set(), tail };
    }
    entry.users++;
    workspaces.set(key, entry);
    return entry;
  }

  function schedule(slot: Workspace) {
    if (slot.links >= slot.pending.size) return;
    slot.links++;
    slot.tail = slot.tail
      .then(() => {
        slot.links--;
        const next = slot.pending.values().next().value;
        if (next) {
          slot.pending.delete(next);
          return next();
        }
      })
      .then((finish) => finish?.());
  }

  function serve(call: EngineCall): Promise<EngineReply> | EngineReply {
    const command = async (assembly: Assembly): Promise<EngineReply> => {
      let declined: string | undefined;
      const decline = (reason: string): void => {
        declined = reason;
      };
      const options = localCommandOptions(
        assembly,
        readOnlyCatalog(assembly.catalog, decline),
        true,
        caller,
      );
      const local = options.call!;
      const resolve = local.resolveContext;
      const output = capture();
      const exitCode = await runCommand(call.argv, {
        ...options,
        call: {
          ...local,
          ...(call.signal && { signal: call.signal }),
          resolveContext(declaration, context, explicit) {
            if (declaration.context === "leased") {
              decline("leased");
              throw new ForgeFailure({
                code: "UNAVAILABLE",
                message: DECLINED_MESSAGE,
                retry: "never",
              });
            }
            return resolve === undefined
              ? context
              : resolve(declaration, context, explicit);
          },
        },
        output: output.stream,
      });
      if (declined !== undefined)
        return { v: 1, kind: "decline", reason: declined };
      return { v: 1, kind: "done", exitCode, stdout: output.text() };
    };
    const { cwd, env } = call;
    if (!fullyAbsolute(cwd) || entryKind(cwd, ".") !== "directory")
      return { v: 1, kind: "decline", reason: "error" };
    const home = process.platform === "win32" ? env.USERPROFILE : env.HOME;
    const override = deviceRootOverride(env);
    if (!home || !fullyAbsolute(home) || (env.HOME && !fullyAbsolute(env.HOME)))
      return { v: 1, kind: "decline", reason: "home" };
    const deviceRoot = override ? resolve(cwd, override) : join(home, ".forge");
    const caller = override ? { ...env, FORGE_DEVICE_ROOT: deviceRoot } : env;
    const temp = resolve(
      cwd,
      process.platform === "win32"
        ? env.TEMP ||
            env.TMP ||
            join(env.SYSTEMROOT || env.WINDIR || "C:\\Windows", "temp")
        : env.TMPDIR || env.TMP || env.TEMP || "/tmp",
    );
    const slot = acquire(engineWorkspaceKey(cwd, deviceRoot, caller));
    if (!slot) return { v: 1, kind: "decline", reason: "busy" };
    const result = Promise.withResolvers<EngineReply>();
    const wait = deadline();
    const busy: EngineReply = { v: 1, kind: "decline", reason: "busy" };
    let stopped = false;
    let offWait = () => {};
    let offCall = () => {};
    const detach = () => {
      offWait();
      offCall();
    };
    const expired = () => {
      stopped = true;
      detach();
      if (slot.pending.delete(task)) slot.users--;
      result.resolve(busy);
    };
    const context = { cwd, env: caller, temp, busy: false };
    let started = false;
    const task = () =>
      Promise.resolve()
        .then(() =>
          storeCaller.run(context, () =>
            withCallerResolution(
              context,
              home,
              temp,
              env.SYSTEMROOT,
              async () => {
                if (wait.aborted || call.signal?.aborted) return busy;
                slot.assembly ??= await open({
                  root: cwd,
                  signal: call.signal
                    ? AbortSignal.any([wait, call.signal])
                    : wait,
                  deviceRoot,
                  providers: { env: caller },
                  singleFlight: true,
                });
                if (wait.aborted || call.signal?.aborted || context.busy)
                  return busy;
                detach();
                started = true;
                const assembly = slot.assembly;
                const reply = await assembly.warmCall(() =>
                  command(assembly).finally(() =>
                    assembly.reportCapture.drain(),
                  ),
                );
                return context.busy ? busy : reply;
              },
            ),
          ),
        )
        .catch((error: unknown): EngineReply => {
          if (context.busy) return busy;
          if (!started) return { v: 1, kind: "decline", reason: "error" };
          const { exitCode, stdout } = commandFailure(error);
          return { v: 1, kind: "done", exitCode, stdout };
        })
        .finally(async () => {
          detach();
          if (context.busy && slot.assembly) {
            const stale = slot.assembly;
            delete slot.assembly;
            await stale.close().catch(() => undefined);
          }
          slot.users--;
        })
        .then((reply) => () => result.resolve(reply));
    slot.pending.add(task);
    schedule(slot);
    offWait = onAbort(wait, expired);
    if (!stopped && call.signal) offCall = onAbort(call.signal, expired);
    return result.promise;
  }

  return {
    run(call) {
      const reason = declineReason(call.argv);
      if (reason) return Promise.resolve({ v: 1, kind: "decline", reason });
      const env = { ...call.env };
      if (process.platform === "win32") {
        for (const name of Object.keys(env).sort()) {
          const upper = name.toUpperCase();
          if (upper === name) continue;
          if (!Object.hasOwn(env, upper)) env[upper] = env[name]!;
          delete env[name];
        }
      }
      if (closing)
        return Promise.resolve({ v: 1, kind: "decline", reason: "closing" });
      try {
        return Promise.resolve(serve({ ...call, env }));
      } catch {
        return Promise.resolve({ v: 1, kind: "decline", reason: "error" });
      }
    },
    close() {
      closing ??= Promise.allSettled(
        [...workspaces.values()].map(async (slot) => {
          await slot.tail;
          await slot.assembly?.close();
        }),
      ).then(() => workspaces.clear());
      return closing;
    },
  };
}
