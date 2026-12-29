import { Readable, Writable } from "node:stream";
import { escapeDisplayText } from "../contract/display-text.ts";
import type { McpExposure } from "../generated/types.ts";
import type { McpTransportPort } from "../ports/mcp-transport.ts";
import type { SurfaceCatalog } from "./catalog.ts";
import { runCli } from "./cli.ts";
import type { CallOptions } from "./dispatch.ts";
import { failure, respond } from "./result.ts";
import { inputStdinLimitMessage, substituteInputStdin } from "./stdin-input.ts";

export interface CommandOptions {
  readonly confirmations?: readonly (() => Promise<void>)[];
  readonly catalog: SurfaceCatalog;
  readonly version: string;
  readonly call?: CallOptions;
  readonly coreHelpNouns?: readonly string[];
  readonly rootHelpDescription?: string;
  readonly mcp?: McpTransportPort;
  readonly exposure?: McpExposure;
  readonly input?: Readable;
  readonly output?: Writable;
  readonly errorOutput?: Writable;
  readonly onMcpOutputFailure?: (exitCode: number) => void;
}

/** Assembly injects the catalog and transport; no block or adapter is selected here. */
export async function runCommand(
  argv: readonly string[],
  options: CommandOptions,
): Promise<number> {
  const output = options.output ?? process.stdout;
  const input = options.input ?? process.stdin;
  const errorOutput = options.errorOutput ?? process.stderr;
  if (argv.length === 1 && (argv[0] === "--version" || argv[0] === "-v")) {
    output.write(escapeDisplayText(`${options.version}\n`));
    return 0;
  }
  if (argv[0] === "--mcp") {
    if (argv.length !== 1 || options.mcp === undefined) {
      const response = respond(
        failure(
          "UNAVAILABLE",
          "MCP requires an assembled transport and no additional arguments.",
        ),
      );
      errorOutput.write(escapeDisplayText(response.stdout));
      return response.exitCode;
    }
    let outputFailureCode: number | undefined;
    const { createMcpHandlers } = await import("./mcp.ts");
    const opened = await options.mcp.open({
      handlers: createMcpHandlers(
        options.catalog,
        options.exposure,
        options.call,
      ),
      serverName: "forge",
      serverVersion: options.version,
      input: Readable.toWeb(input),
      output: Writable.toWeb(output),
      onOutputError: () => {
        if (outputFailureCode !== undefined) return;
        const response = respond(
          failure("UNAVAILABLE", "MCP stdout write failed."),
        );
        outputFailureCode = response.exitCode;
        options.onMcpOutputFailure?.(response.exitCode);
        errorOutput.write(escapeDisplayText(response.stdout));
      },
    });
    if (!opened.ok) {
      const response = respond(
        failure("UNAVAILABLE", opened.unavailable.reason),
      );
      errorOutput.write(escapeDisplayText(response.stdout));
      return response.exitCode;
    }
    await new Promise<void>((resolve) => {
      if (input.readableEnded || input.destroyed) resolve();
      else input.once("close", resolve).once("end", resolve);
    });
    await opened.handle.close();
    return outputFailureCode ?? 0;
  }
  let commandArgv = argv;
  if (argv[0] !== "--hook" && argv[0] !== "--mcp") {
    const substituted = await substituteInputStdin(argv, input);
    if (substituted.kind === "limit") {
      const response = respond(
        failure("LIMIT_EXCEEDED", inputStdinLimitMessage()),
      );
      output.write(escapeDisplayText(response.stdout));
      return response.exitCode;
    }
    commandArgv = substituted.argv;
  }
  const response =
    argv[0] === "--hook"
      ? argv.length === 2 && argv[1] !== undefined
        ? await (
            await import("./hook.ts")
          ).runHook(options.catalog, argv[1], input, {
            ...options.call,
            foreground: true,
          })
        : respond(failure("INPUT_INVALID", "Expected --hook <noun.verb>."))
      : await runCli(
          options.catalog,
          commandArgv,
          options.call,
          options.coreHelpNouns,
          options.rootHelpDescription,
        );
  const text = escapeDisplayText(response.stdout);
  if (response.stderr) errorOutput.write(escapeDisplayText(response.stderr));
  if (response.envelope.ok && options.confirmations?.length) {
    const written = await new Promise<boolean>((resolve) => {
      output.write(text, (error) => resolve(!error));
    });
    if (!written) return 1;
    for (const confirm of options.confirmations) await confirm();
  } else output.write(text);
  return response.exitCode;
}
