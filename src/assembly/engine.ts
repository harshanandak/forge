import { shippedOperationDeclarations } from "./capture.ts";
import { readGlobalFlags } from "../contract/command-line.ts";
import { Writable } from "node:stream";
import { checkoutLayout } from "../adapters/vcs-git/index.ts";
import type { OperationDeclaration } from "../generated/types.ts";
import { runCommand } from "../surface/command.ts";
import { inputStdinIndex } from "../surface/stdin-input.ts";
import { formerTarget, type SurfaceCatalog } from "../surface/catalog.ts";
import { localCommandOptions } from "./command.ts";
import { daemonDeviceRoot } from "./daemon-protocol.ts";
import { ForgeFailure } from "../contract/failure.ts";
import {
  assemblyEnvironment,
  createAssembly,
  localCall,
  type Assembly,
} from "./index.ts";

export interface EngineCall {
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

export const ENGINE_WORKSPACE_LIMIT = 4;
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

function replaceEnvironment(next: Readonly<Record<string, string>>): void {
  for (const name of Object.keys(process.env))
    if (!Object.hasOwn(next, name)) Reflect.deleteProperty(process.env, name);
  for (const [name, value] of Object.entries(next))
    if (process.env[name] !== value) process.env[name] = value;
}

async function asClient<T>(
  env: Readonly<Record<string, string>>,
  cwd: string,
  run: () => Promise<T>,
): Promise<T> {
  const ownEnv: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env))
    if (value !== undefined) ownEnv[name] = value;
  const ownCwd = process.cwd();
  replaceEnvironment(env);
  try {
    process.chdir(cwd);
    return await run();
  } finally {
    replaceEnvironment(ownEnv);
    process.chdir(ownCwd);
  }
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
      if (declaration === undefined || !servesWarm(declaration)) {
        declined(`writes:${request.op}`);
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
  return JSON.stringify([
    root,
    deviceRoot,
    checkoutLayout(root),
    assemblyEnvironment(env),
  ]);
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
): ForgeEngine {
  const workspaces = new Map<string, Promise<Assembly>>();
  const declineReason = shippedOperations();
  let queue: Promise<unknown> = ready;

  async function workspace(
    root: string,
    deviceRoot: string,
    env: Readonly<Record<string, string>>,
  ) {
    const key = engineWorkspaceKey(root, deviceRoot, env);
    let opened = workspaces.get(key);
    workspaces.delete(key);
    if (opened === undefined) {
      const created = createAssembly({ root, deviceRoot, singleFlight: true });
      created.catch(() => {
        if (workspaces.get(key) === created) workspaces.delete(key);
      });
      opened = created;
    }
    workspaces.set(key, opened);
    for (const [stale, evicted] of workspaces) {
      if (workspaces.size <= limit) break;
      workspaces.delete(stale);
      void evicted.then((assembly) => assembly.close()).catch(() => undefined);
    }
    return await opened;
  }

  async function serve(call: EngineCall): Promise<EngineReply> {
    const command = async (assembly: Assembly): Promise<EngineReply> => {
      let declined: string | undefined;
      const decline = (reason: string): void => {
        declined = reason;
      };
      const options = localCommandOptions(
        assembly,
        readOnlyCatalog(assembly.catalog, decline),
      );
      const local = localCall(assembly);
      const resolve = local.resolveContext;
      const output = capture();
      const exitCode = await runCommand(call.argv, {
        ...options,
        call: {
          ...local,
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
    return await asClient(call.env, call.cwd, async () => {
      const assembly = await workspace(
        call.cwd,
        daemonDeviceRoot(call.env),
        call.env,
      );
      return await assembly.warmCall(() => command(assembly));
    });
  }

  return {
    run(call) {
      const reason = declineReason(call.argv);
      if (reason) return Promise.resolve({ v: 1, kind: "decline", reason });
      const next = queue.then(
        () => serve(call),
        () => serve(call),
      );
      queue = next.catch(() => undefined);
      return next.catch((): EngineReply => ({
        v: 1,
        kind: "decline",
        reason: "error",
      }));
    },
    async close() {
      await queue;
      const open = [...workspaces.values()];
      workspaces.clear();
      await Promise.allSettled(
        open.map(async (assembly) => (await assembly).close()),
      );
    },
  };
}
