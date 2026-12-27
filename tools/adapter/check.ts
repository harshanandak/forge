import {
  escapeDisplayText,
  quoteDisplayText as quote,
} from "../../src/contract/display-text.ts";
import { compare, load, parseAdapter, parseInventory } from "./adapter.ts";

function describe(report: ReturnType<typeof compare>): string {
  const names = (list: readonly string[]) =>
    list.map(quote).join(", ") || "none";
  return [
    `Usable: ${names(report.usable.map(({ name }) => name))}`,
    `Unchanged: ${names(report.unchanged)}`,
    `New: ${names(report.added)}`,
    `Removed, not usable: ${names(report.removed)}`,
    `Description changed: ${names(report.descriptionsChanged)}`,
    ...report.hints.map(
      ({ name, hints }) =>
        `Hints from the tool: ${quote(name)}: ${JSON.stringify(hints)}`,
    ),
    ...report.dropped.map(
      ({ name, rules }) =>
        `Rules Forge does not check: ${quote(name)}: ${names(rules)}`,
    ),
    ...report.changed.map(
      ({ name, parts, fingerprint }) =>
        `${parts.join() === "tool" ? "Only the tool's version or integrity changed" : "Changed"}: ${quote(name)}: ${parts.join(", ")}. Fingerprint now: ${fingerprint}`,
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
