import { respond } from "../surface/result.ts";

const CLOSED_PIPE_CODES = new Set(["EPIPE", "EOF"]);

function wantsText(argv: readonly string[]): boolean {
  let text = false;
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (token === "--") break;
    if (token === "--input") index++;
    else if (token === "--text") text = true;
    else if (token === "--json") text = false;
  }
  return text;
}

export interface EarlyExitGuard {
  invoking(op: string, registered: () => boolean): void;
  finish(): void;
}
export function guardEarlyExit(argv: readonly string[]): EarlyExitGuard {
  const { stdout } = process;
  const write: typeof stdout.write = stdout.write.bind(stdout);
  let written = false;
  let failed = false;
  let operation = (): string | undefined => undefined;
  stdout.write = ((...args: Parameters<typeof write>) => {
    written = true;
    return failed || write(...args);
  }) as typeof write;
  stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (!CLOSED_PIPE_CODES.has(error.code ?? "")) throw error;
    failed = true;
    process.exitCode = 1;
  });
  const onExit = (): void => {
    if (written) return;
    written = true;
    failed = true;
    process.exitCode = 1;
    try {
      const op = operation();
      const response = respond(
        {
          ok: false,
          ...(op === undefined ? {} : { op }),
          status: "FAIL",
          error: {
            code: "INTERNAL",
            message: "The command stopped before it returned a result.",
            retry: "reconcile_first",
          },
          warnings: [],
        },
        wantsText(argv),
      );
      write(response.stdout);
    } catch {
      return;
    }
  };
  process.prependListener("exit", onExit);
  return {
    invoking(op, registered) {
      operation = () => {
        try {
          return registered() ? op : undefined;
        } catch {
          return undefined;
        }
      };
    },
    finish() {
      process.off("exit", onExit);
      stdout.write = write;
      if (failed) process.exitCode = 1;
    },
  };
}
