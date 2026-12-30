import { discoveryHints } from "../generated/core-discovery.ts";
import { commandsFor, type McpCandidate } from "../contract/mcp.ts";
import { cliWords, inputFlag } from "../contract/naming.ts";
import { renderExample } from "../contract/example.ts";
import { record } from "./dispatch.ts";

interface HelpEntry extends McpCandidate {
  readonly experimental?: true;
}

function groupByNoun(entries: readonly HelpEntry[]): Map<string, HelpEntry[]> {
  const groups = new Map<string, HelpEntry[]>();
  for (const entry of entries) {
    const noun = entry.op.split(".")[0]!;
    const group = groups.get(noun);
    if (group === undefined) groups.set(noun, [entry]);
    else group.push(entry);
  }
  return groups;
}

function rootHelpEntries(
  entries: readonly McpCandidate[],
  coreNouns: readonly string[] | undefined,
): readonly HelpEntry[] {
  if (coreNouns === undefined) return entries;
  const groups = groupByNoun(entries);
  const experimentalNouns = [...groups.keys()]
    .filter((noun) => !coreNouns.includes(noun))
    .sort();
  return [
    ...coreNouns.flatMap((noun) => groups.get(noun) ?? []),
    ...experimentalNouns.flatMap((noun) =>
      groups
        .get(noun)!
        .map((entry) => ({ ...entry, experimental: true as const })),
    ),
  ];
}

function nounLines(
  entries: readonly HelpEntry[],
  alphabetical: boolean,
): string[] {
  const groups = groupByNoun(entries);
  const nouns = [...groups.keys()];
  if (alphabetical) nouns.sort();
  return nouns.map(
    (noun) =>
      `  ${noun.padEnd(14)} ${groups
        .get(noun)!
        .map(
          (entry) =>
            entry.op.split(".").slice(1).join(" ") ||
            (entry.declaration.args ?? []).map((arg) => `<${arg}>`).join(" "),
        )
        .join(", ")}`,
  );
}

function synopsis(entry: McpCandidate): string {
  const schema = entry.argumentSchema ?? entry.inputSchema;
  const required = Array.isArray(schema.required) ? schema.required : [];
  const positional = entry.declaration.args ?? [];
  const words = cliWords(entry.op) ?? [entry.op];
  const flagged = required.filter(
    (key): key is string =>
      typeof key === "string" && !positional.includes(key),
  );
  if (flagged.some((key) => inputFlag(key) === undefined))
    return [...words, "--input <JSON>"].join(" ");
  return [
    ...words,
    ...positional.map((key) =>
      required.includes(key) ? `<${key}>` : `[${key}]`,
    ),
    ...flagged.map((key) => `--${inputFlag(key)} <${key}>`),
  ].join(" ");
}

function schemaType(value: unknown): string {
  const schema = record(value);
  if (schema?.type === "array") return `${schemaType(schema.items)}[]`;
  if (typeof schema?.type === "string") return schema.type;
  if (Array.isArray(schema?.type)) return schema.type.join(" | ");
  if (Array.isArray(schema?.enum)) return schema.enum.map(String).join(" | ");
  for (const key of ["oneOf", "anyOf"])
    if (Array.isArray(schema?.[key]))
      return schema[key].map(schemaType).join(" | ");
  return "JSON";
}

/** Render only catalog metadata; asking for help never invokes an operation. */
export function renderHelp(
  entries: readonly McpCandidate[],
  op?: string,
  coreNouns?: readonly string[],
  rootDescription?: string,
  note?: string,
  catalog: readonly McpCandidate[] = entries,
): string {
  const lines = [
    ...(op === undefined && rootDescription !== undefined
      ? [rootDescription, ""]
      : []),
    `Usage: forge${op === undefined || entries.length === 0 ? " <noun> <verb>" : ` ${op.replaceAll(".", " ").trimEnd()}${op.endsWith(".") ? " <verb>" : ""}`} [arguments] [flags]`,
    "",
  ];
  if (op === "catalog.")
    lines.push(
      "forge catalog --dts  Write TypeScript declarations to stdout.",
      "",
    );
  if (op === undefined) {
    const grouped = rootHelpEntries(entries, coreNouns);
    const core = grouped.filter((entry) => !entry.experimental);
    const experimental = grouped.filter((entry) => entry.experimental);
    if (core.length > 0 || coreNouns === undefined)
      lines.push("Commands:", ...nounLines(core, coreNouns === undefined), "");
    if (experimental.length > 0)
      lines.push("Experimental:", ...nounLines(experimental, false), "");
    lines.push(
      "Run forge <noun> --help for verbs; forge <noun> <verb> --help for flags and examples.",
    );
  } else {
    lines.push("Commands:");
    for (const entry of entries) {
      lines.push(
        `  ${synopsis(entry)}`,
        `    ${entry.docs.summary.replace(/\s+/g, " ")}`,
      );
      if (!op.endsWith(".")) {
        lines.push(
          `    Example: ${renderExample(entry.op, entry.docs, entry.argumentSchema ?? entry.inputSchema, entry.declaration.args)}`,
          "",
          "Arguments:",
        );
        const schema = entry.argumentSchema ?? entry.inputSchema;
        const required = Array.isArray(schema.required) ? schema.required : [];
        for (const [key, value] of Object.entries(
          record(schema.properties) ?? {},
        )) {
          const property = record(value);
          const meaning =
            typeof property?.description === "string"
              ? property.description.replace(/\s+/g, " ").trim()
              : `Set ${key.replace(/[A-Z]/g, (letter) => ` ${letter.toLowerCase()}`)}.`;
          const argument =
            property?.const === true || property?.["x-cli-switch"] === true
              ? ""
              : ` <${schemaType(value)}>`;
          const flag = inputFlag(key);
          const name = flag === undefined ? key : `--${flag}`;
          const how =
            flag !== undefined
              ? ""
              : entry.declaration.args?.includes(key)
                ? ", positional"
                : ", --input only";
          lines.push(
            `  ${name}${argument} (${required.includes(key) ? "required" : "optional"}${how})  ${meaning}`,
          );
        }
      }
      lines.push("");
    }
    if (entries.length === 0)
      lines.push(
        "  No matching commands.",
        ...(note === undefined ? [] : [`  ${note}`]),
        "",
      );
    else if (!op.endsWith("."))
      lines.push(
        "Use existing records and files in examples; read current ids and revisions first.",
        "",
      );
  }
  lines.push(
    "Flags:",
    "  -h, --help     Show help",
    "  --input JSON|- Pass operation arguments as JSON or read one JSON value from stdin",
    "  --text         Render operation results as text (default: JSON)",
    "  --mcp          Start the MCP stdio server",
    "  -v, --version  Print the installed version",
    "",
    ...discoveryHints.flatMap(({ stdin }) => {
      if (!stdin) return [];
      const command =
        commandsFor(catalog, stdin.op, (entry) => entry.builtin !== false)[0] ??
        `forge ${stdin.op.replaceAll(".", " ")}`;
      return [
        `PowerShell stdin: '${JSON.stringify(stdin.input)}' | ${command} --input -`,
      ];
    }),
    "Full contract: add --json to help (forge --help --json).",
    "",
  );
  return lines.join("\n");
}
