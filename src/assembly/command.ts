import { AsyncLocalStorage } from "node:async_hooks";
import { Writable } from "node:stream";
import { isDoctorCommand } from "./doctor-command.ts";
import { delivery } from "./write-delivery.ts";
import { version } from "../version.ts";
import { ForgeFailure } from "../contract/failure.ts";
import { escapeDisplayText } from "../contract/display-text.ts";
import { runCommand, type CommandOptions } from "../surface/command.ts";
import { failure, respond } from "../surface/result.ts";
import { localCall, withLocalCommandAssembly } from "./index.ts";
import type { Assembly } from "./index.ts";
import type { SurfaceCatalog } from "../surface/catalog.ts";
import { isStatusCommand } from "./up-command.ts";

const streamContext = new AsyncLocalStorage<{ suppressed: boolean }>();

export function suppressStreamedEnvelope(): void {
  const store = streamContext.getStore();
  if (store !== undefined) store.suppressed = true;
}

/** Keep host bootstrap and its failures inside the CLI's response boundary. */
export async function runLocalCommand(
  argv: readonly string[],
  onMcpOutputFailure?: (exitCode: number) => void,
): Promise<number> {
  return await localCommandResult(argv, () =>
    withLocalCommandAssembly(argv[0] !== "--mcp", (assembly) =>
      dispatchLocalCommand(
        argv,
        assembly,
        assembly.catalog,
        onMcpOutputFailure,
      ),
    ),
  );
}

export function localCommandOptions(
  assembly: Assembly,
  catalog: SurfaceCatalog = assembly.catalog,
  capture = true,
  env?: Readonly<Record<string, string>>,
): CommandOptions {
  return {
    catalog,
    version,
    call: localCall(assembly, capture, env),
    coreHelpNouns: ["issue", "check", "pr", "memory"],
    rootHelpDescription:
      "Local-first work ledger and deep memory layer for coding agents (claims, check receipts, merge gates, and a self-hostable Vercel Board-compatible backend).",
    mcp: {
      async open(transportOptions) {
        const { assemblyMcp } = await import("./mcp.ts");
        return assemblyMcp(assembly, true).open(transportOptions);
      },
    },
  };
}

export function dispatchLocalCommand(
  argv: readonly string[],
  assembly: Assembly,
  catalog: SurfaceCatalog = assembly.catalog,
  onMcpOutputFailure?: (exitCode: number) => void,
): Promise<number> {
  const capture = !isDoctorCommand(argv);
  const confirmations: (() => Promise<void>)[] = [];
  return delivery.run(confirmations, () => {
    const base = {
      confirmations,
      ...localCommandOptions(assembly, catalog, capture),
      ...(onMcpOutputFailure === undefined ? {} : { onMcpOutputFailure }),
    };
    if (!isStatusCommand(argv)) return runCommand(argv, base);
    const store = { suppressed: false };
    const output = new Writable({
      write(chunk: Buffer | string, _encoding, done) {
        if (store.suppressed) done();
        else process.stdout.write(chunk, done);
      },
    });
    return streamContext.run(store, () =>
      runCommand(argv, { ...base, output }),
    );
  });
}

export async function localCommandResult(
  argv: readonly string[],
  execute: () => Promise<number>,
): Promise<number> {
  try {
    return await execute();
  } catch (error) {
    const response = commandFailure(error);
    if (argv[0] === "--mcp") {
      process.stderr.write(escapeDisplayText(response.stdout));
    } else {
      process.stdout.write(response.stdout);
    }
    return response.exitCode;
  }
}

export function commandFailure(error: unknown): ReturnType<typeof respond> {
  return respond(
    error instanceof ForgeFailure
      ? { ok: false, status: "FAIL", error: error.error, warnings: [] }
      : failure(
          "INTERNAL",
          error instanceof Error ? error.message : "Assembly failed",
        ),
  );
}
