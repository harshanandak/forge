import { localForgeCommand } from "../adapters/node-runtime/catalog.ts";
import { quoteExampleArgument } from "../contract/example.ts";

export function grantCommand(
  digest: string,
  effects: readonly string[],
): string {
  const prefix = localForgeCommand([
    "config",
    "grant",
    "--digest",
    digest,
    "--effects",
  ]);
  const json = JSON.stringify(effects);
  const bash = quoteExampleArgument(json, "POSIX", false);
  const legacy = quoteExampleArgument(json, "PowerShell 5.1", false);
  return `Bash or PowerShell 7.3+: ${prefix} ${bash}\nWindows PowerShell 5.1 or PowerShell 7.0-7.2: ${prefix} ${legacy}`;
}
