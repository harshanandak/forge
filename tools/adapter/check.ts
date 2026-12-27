import { basename, dirname, resolve } from "node:path";
import { nodeProjectFiles } from "../../src/adapters/fs/project-files.ts";
import {
  escapeDisplayText,
  quoteDisplayText as quote,
} from "../../src/contract/display-text.ts";
import { redactDiagnosticPaths } from "../../src/contract/rooted-paths.ts";
import { DEFAULT_PARSE_LIMITS } from "../../src/contract/untrusted.ts";
import { compare, parseAdapter, parseInventory } from "./adapter.ts";

function load<T>(path: string, parse: (bytes: Uint8Array) => T): T {
  try {
    const files = nodeProjectFiles(dirname(resolve(path)));
    return parse(files.read(basename(path), DEFAULT_PARSE_LIMITS.maxBytes));
  } catch (cause) {
    const why = redactDiagnosticPaths((cause as Error).message);
    throw new Error(`${path} is refused: ${why}`, { cause });
  }
}

function describe(report: ReturnType<typeof compare>): string {
  const names = (list: readonly string[]) =>
    list.map(quote).join(", ") || "none";
  return [
    `Usable: ${names(report.usable.map(({ name }) => name))}`,
    `Unchanged: ${names(report.unchanged)}`,
    `New: ${names(report.added)}`,
    `Removed, not usable: ${names(report.removed)}`,
    `Description changed: ${names(report.descriptionsChanged)}`,
    ...report.changed.map(
      ({ name, parts, fingerprint }) =>
        `Changed: ${quote(name)}: ${parts.join(", ")}. Fingerprint now: ${fingerprint}`,
    ),
    ...report.quarantined.map(
      ({ name, reasons }) =>
        `Quarantined, not usable: ${quote(name)}: ${escapeDisplayText(reasons.join("; "), "fragment")}`,
    ),
  ].join("\n");
}

const args = process.argv.slice(2);
const json = args.includes("--json");
const [known, now, ...rest] = args.filter((arg) => arg !== "--json");
try {
  if (!known || !now || rest.length > 0)
    throw new Error("usage: check.ts <adapter> <inventory> [--json]");
  const report = compare(load(known, parseAdapter), load(now, parseInventory));
  const ok = report.quarantined.length + report.removed.length === 0;
  const machine = () => JSON.stringify({ ok, ...report }, null, 2);
  console.log(json ? escapeDisplayText(machine()) : describe(report));
  process.exitCode = ok ? 0 : 1;
} catch (error) {
  console.error(escapeDisplayText((error as Error).message, "fragment"));
  process.exitCode = 2;
}
