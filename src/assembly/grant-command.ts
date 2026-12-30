import { localForgeCommand } from "../adapters/node-runtime/catalog.ts";
import { quoteExampleArgument } from "../contract/example.ts";

export function grantCommands(
  digest: string,
  effects: readonly string[],
): string[] {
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
  return [prefix + " " + bash, prefix + " " + legacy];
}

export function grantCommand(
  digest: string,
  effects: readonly string[],
): string {
  const [bash, legacy] = grantCommands(digest, effects);
  const modern = "Bash or PowerShell 7.3+: " + bash;
  const both = `${modern}\nWindows PowerShell 5.1 or PowerShell 7.0-7.2: ${legacy}`;
  if (both.length <= 2000) return both;
  if (modern.length <= 2000) return modern;
  return `Run forge block reconcile and grant effects in batches for ${digest}.`;
}
