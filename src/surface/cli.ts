import { cliOperation, type McpCandidate } from "../contract/mcp.ts";
import { ForgeFailure } from "../contract/failure.ts";
import { inputError } from "../contract/input-error.ts";
import { propertyFromFlag } from "../contract/naming.ts";
import { pointerFragment } from "../contract/schema.ts";
import { formerTarget, warnFormer, type SurfaceCatalog } from "./catalog.ts";
import {
  dispatch,
  notifyReportFailure,
  record,
  success,
  unknownCommand,
  visible,
  withRetrySchema,
  type CallOptions,
} from "./dispatch.ts";
import { failure, respond, type SurfaceResponse } from "./result.ts";
import { discoveryOperations } from "./discovery.ts";
import { renderText } from "./result.ts";
import { renderHelp } from "./help.ts";

const builtins = discoveryOperations.map((entry) => entry.op);

function inputPropertyNames(schema: unknown): Set<string> {
  const names = new Set<string>();
  const refs = new Set<string>();
  const visit = (value: unknown): void => {
    const node = record(value);
    const type = node?.type;
    if (
      (typeof type === "string" && type !== "object") ||
      (Array.isArray(type) && !type.includes("object"))
    )
      return;
    for (const name of Object.keys(record(node?.properties) ?? {}))
      names.add(name);
    const ref = node?.$ref;
    if (typeof ref === "string" && ref.startsWith("#") && !refs.has(ref)) {
      refs.add(ref);
      const target = pointerFragment(ref.slice(1))?.reduce<unknown>(
        (value, key) => {
          const object = record(value);
          return object && Object.hasOwn(object, key) ? object[key] : undefined;
        },
        schema,
      );
      visit(target);
    }
    for (const keyword of ["allOf", "anyOf", "oneOf"]) {
      const branches = node?.[keyword];
      if (Array.isArray(branches)) branches.forEach(visit);
    }
  };
  visit(schema);
  return names;
}

function help(catalog: SurfaceCatalog, options: CallOptions, op?: string) {
  const entries = visible(catalog, options.caller);
  const operations =
    op === undefined
      ? entries
      : entries.filter(
          (c) => c.op === op || (op.endsWith(".") && c.op.startsWith(op)),
        );
  return {
    usage: "forge <noun> <verb> [arguments] [--input JSON|-] [--text]",
    options: [
      "--help",
      "--json (full help contract; default for operation results)",
      "--text",
      "--input JSON|-",
      "--dry-run",
      "--hook <noun.verb> (JSON stdin)",
      "--mcp (assembled stdio transport)",
    ],
    operations: operations.map(withRetrySchema),
  };
}

function argumentType(schema: unknown): unknown {
  const property = record(schema);
  return (
    property?.type ??
    (property?.const === true || property?.["x-cli-switch"] === true
      ? "boolean"
      : undefined)
  );
}

function argumentValue(raw: string, schema: unknown): unknown {
  const type = argumentType(schema);
  if (type === "string" || type === undefined) return raw;
  if (type === "boolean") {
    const value = raw.trim();
    if (value !== "true" && value !== "false")
      throw new Error("Expected a boolean.");
    return value === "true";
  }
  const value: unknown = JSON.parse(raw);
  if (type === "integer" && !Number.isInteger(value))
    throw new Error("Expected an integer.");
  if (type === "number" && typeof value !== "number")
    throw new Error("Expected a number.");
  return value;
}

function mapArguments(
  tokens: readonly string[],
  entry: McpCandidate | undefined,
): unknown {
  const properties =
    record((entry?.argumentSchema ?? entry?.inputSchema)?.properties) ?? {};
  const schema = entry?.argumentSchema ?? entry?.inputSchema ?? {};
  const positions = entry?.declaration.args ?? [];
  const result: Record<string, unknown> = Object.create(null) as Record<
    string,
    unknown
  >;
  let position = 0;
  let literal = false;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === undefined) continue;
    if (!literal && token === "--") {
      literal = true;
      continue;
    }
    if (!literal && token.startsWith("--")) {
      const [flag = "", inline] = token.slice(2).split(/=(.*)/s);
      const key = propertyFromFlag(flag) ?? "";
      if (!Object.hasOwn(properties, key))
        throw new Error(
          "Unknown argument. Use --help to see accepted arguments.",
        );
      const repeat = record(properties[key])?.["x-cli-repeat"] === true;
      if (!repeat && Object.hasOwn(result, key))
        throw new Error(`Duplicate argument ${key}.`);
      const type = argumentType(properties[key]);
      const next = tokens[i + 1];
      const booleanSwitch =
        type === "boolean" &&
        inline === undefined &&
        (next === undefined ||
          next.startsWith("--") ||
          !["true", "false"].includes(next));
      const raw = inline ?? (booleanSwitch ? "true" : tokens[++i]);
      if (raw === undefined) throw new Error(`Missing value for --${key}.`);
      if (repeat) {
        const values = (result[key] ??= []) as string[];
        values.push(raw);
      } else result[key] = argumentValue(raw, properties[key]);
    } else {
      const key = positions[position++];
      if (key === undefined) {
        throw new ForgeFailure(
          inputError(
            entry?.op ?? "",
            [
              {
                pointer: `/arguments/${position - 1}`,
                keyword: "false",
                message: `Unexpected argument at position ${position}. Use named flags or --input JSON.`,
                expected:
                  "declared flags or --input JSON; no positional argument at this position",
                received: "[redacted]",
              },
            ],
            entry?.docs,
            schema,
            positions,
          ),
        );
      }
      if (Object.hasOwn(result, key))
        throw new Error(`Duplicate argument ${key}.`);
      result[key] = argumentValue(token, properties[key]);
    }
  }
  return result;
}

/** Parse only surface flags here; operation arguments come exclusively from catalog schemas. */
export async function runCli(
  catalog: SurfaceCatalog,
  argv: readonly string[],
  options: CallOptions = { caller: "agent" },
  coreHelpNouns?: readonly string[],
  rootHelpDescription?: string,
): Promise<SurfaceResponse> {
  if (argv[0] === "help") argv = [...argv.slice(1), "--help"];
  let text = false;
  let helpRequested = false;
  let json = false;
  let dryRun = options.dryRun;
  let rawInput: string | undefined;
  const outputFlags = new Set<string>();
  const tokens: string[] = [];
  let literal = false;
  try {
    for (let i = 0; i < argv.length; i++) {
      const token = argv[i];
      if (token === undefined) continue;
      if (literal) {
        tokens.push(token);
        continue;
      }
      if (token === "--") {
        literal = true;
        tokens.push(token);
        continue;
      }
      if (token === "--text") {
        outputFlags.add("text");
        text = true;
        json = false;
        continue;
      }
      if (token === "--json") {
        outputFlags.add("json");
        text = false;
        json = true;
        continue;
      }
      if (token === "--help" || token === "-h") {
        helpRequested = true;
        continue;
      }
      if (token === "--dry-run") {
        dryRun = true;
        continue;
      }
      if (token === "--input" || token.startsWith("--input=")) {
        if (rawInput !== undefined) throw new Error("Duplicate --input.");
        rawInput = token === "--input" ? argv[++i] : token.slice(8);
        if (rawInput === undefined)
          throw new Error("Missing JSON for --input.");
        continue;
      }
      tokens.push(token);
    }
    const first = tokens.shift();
    let verb =
      first === undefined || first.includes(".") ? undefined : tokens.shift();
    let initialOp =
      first === undefined
        ? undefined
        : first.includes(".")
          ? first
          : `${first}.${verb ?? ""}`;
    let op = initialOp;
    const describing = op === "catalog.describe" && !helpRequested;
    let input: unknown;
    if (describing) {
      if (rawInput !== undefined && tokens.length !== 0)
        throw new Error("Do not mix --input with operation arguments.");
      input =
        rawInput === undefined
          ? mapArguments(
              tokens,
              discoveryOperations.find((entry) => entry.op === op),
            )
          : JSON.parse(rawInput);
    }
    const describedOp = record(input)?.op;
    const entries = catalog.list(
      typeof describedOp === "string" ? describedOp : op,
    );
    const former = formerTarget(entries, op);
    if (former) op = cliOperation(former);
    const commands = entries.map((entry) => ({
      ...entry,
      op: cliOperation(entry),
    }));
    const names = new Set([
      ...builtins,
      ...commands.map((command) => command.op),
    ]);
    if (first !== undefined && !first.includes(".") && names.has(first)) {
      if (verb !== undefined) tokens.unshift(verb);
      verb = undefined;
      initialOp = op = first;
    }
    while (op !== undefined && !names.has(op)) {
      const prefix = op.endsWith(".") ? op : `${op}.`;
      const word = tokens[0];
      if (word === undefined) {
        if (
          helpRequested &&
          commands.some((command) => command.op.startsWith(prefix))
        )
          op = prefix;
        break;
      }
      if (word.includes(".")) break;
      const next: string = prefix + word;
      if (
        !names.has(next) &&
        !commands.some((command) => command.op.startsWith(`${next}.`))
      )
        break;
      op = next;
      tokens.shift();
    }
    if (
      op !== undefined &&
      op === initialOp &&
      verb !== undefined &&
      verb !== "" &&
      !names.has(op)
    ) {
      const create = commands.find(
        (command) =>
          command.declaration.shorthand === true &&
          command.op.split(".")[0] === first &&
          command.declaration.args?.length === 1 &&
          command.declaration.args[0] === "message",
      );
      if (create !== undefined) {
        op = create.op;
        tokens.unshift(verb);
      }
    }
    for (const entry of entries) {
      const name =
        entry.declaration.cli === undefined ? undefined : cliOperation(entry);
      if (
        name !== undefined &&
        (builtins.includes(name) ||
          commands.filter((command) => command.op === name).length > 1)
      )
        return respond(
          failure("NOUN_COLLISION", `CLI command collision: ${name}`),
          text,
        );
    }
    const entry = [...discoveryOperations, ...commands].find(
      (c) => c.op === op,
    );
    const textLines = catalog.textLines?.bind(catalog);
    const target = entries.find((c) => cliOperation(c) === op)?.op ?? op;
    if (
      helpRequested ||
      op === undefined ||
      entry?.declaration.effects.length === 0
    ) {
      const source = catalog;
      // One read uses one discovery view for arguments, visibility and dispatch.
      // The next CLI call asks the host again, including after config or trust edits.
      catalog = {
        list: () => entries,
        invoke: (request, signal, invokeOptions) =>
          source.invoke(request, signal, invokeOptions),
        ...(source.admit === undefined
          ? {}
          : {
              admit: (
                blockId: string,
                op: string,
                dryRun: boolean | undefined,
                input: unknown,
              ) => source.admit!(blockId, op, dryRun, input),
            }),
        ...(source.diagnose === undefined
          ? {}
          : { diagnose: (name: string) => source.diagnose!(name) }),
        ...(source.disabledBlockHint === undefined
          ? {}
          : {
              disabledBlockHint: (noun: string) =>
                source.disabledBlockHint!(noun),
            }),
      };
    }
    if (helpRequested || op === undefined) {
      const result = help({ ...catalog, list: () => commands }, options, op);
      const noun = op?.split(".")[0];
      const note =
        noun === undefined ||
        result.operations.length > 0 ||
        commands.some((command) => command.op.split(".")[0] === noun)
          ? undefined
          : catalog.disabledBlockHint?.(noun);
      const response = respond(
        {
          ...success("catalog.list", result),
          warnings:
            note === undefined ? [] : [{ code: "UNAVAILABLE", message: note }],
        },
        text,
      );
      return json
        ? response
        : {
            ...response,
            stdout: renderHelp(
              result.operations,
              op,
              coreHelpNouns,
              rootHelpDescription,
              note,
              entries,
            ),
          };
    }
    if (
      first === op.slice(0, -1) &&
      op.endsWith(".") &&
      tokens.length === 0 &&
      rawInput === undefined
    ) {
      const operations = visible(
        { ...catalog, list: () => commands },
        options.caller,
        options.readOnly,
      )
        .filter((entry) => entry.op.startsWith(op))
        .map(withRetrySchema);
      if (operations.length > 0) {
        const response = respond(success("catalog.list", { operations }), text);
        return text
          ? {
              ...response,
              stdout:
                operations
                  .map((entry) =>
                    renderText(
                      `${entry.op}  ${entry.docs.summary.replace(/\s+/g, " ")}`,
                    ),
                  )
                  .join("\n") + "\n",
            }
          : response;
      }
    }
    if (!names.has(op)) {
      const direct = entries.some(
        (c) => c.op === op && c.declaration.cli !== undefined,
      );
      const unknown = direct ? unknownCommand(catalog, op) : undefined;
      const result = unknown
        ? failure("UNKNOWN_COMMAND", unknown.message)
        : await dispatch(
            catalog,
            op,
            {},
            dryRun === undefined ? options : { ...options, dryRun },
          );
      if (unknown)
        notifyReportFailure(
          { ...options, ...(dryRun === undefined ? {} : { dryRun }) },
          {
            op: unknown.op,
            code: "UNKNOWN_COMMAND",
            kind: "missing",
            message: unknown.message,
          },
        );
      return respond(result, text);
    }
    if (!describing && rawInput !== undefined) {
      if (tokens.length !== 0)
        throw new Error("Do not mix --input with operation arguments.");
      input = JSON.parse(rawInput);
    } else if (!describing) {
      const properties = inputPropertyNames(
        entry?.argumentSchema ?? entry?.inputSchema,
      );
      for (const name of outputFlags) {
        if (properties.has(name))
          throw new Error(
            `--${name} is reserved for output formatting and cannot supply the ${name} input of ${op}; use --input JSON to supply operation inputs.`,
          );
      }
      input = mapArguments(tokens, entry);
    }
    const dispatched = await dispatch(catalog, target ?? op, input, {
      ...options,
      foreground: true,
      cacheReplies: true,
      ...(dryRun === undefined ? {} : { dryRun }),
    });
    const envelope = warnFormer(
      dispatched,
      former,
      former && cliOperation(former),
    );
    const response = {
      ...respond(envelope, text),
      ...(former ? { stderr: `${envelope.warnings[0]!.message}\n` } : {}),
    };
    if (
      text &&
      entry &&
      envelope.ok &&
      !dryRun &&
      !dispatched.warnings.length
    ) {
      const lines = textLines?.(entry, input, envelope.result);
      if (lines) {
        const stdout = lines
          .map((s) => s.replaceAll("\n", "\\n") + "\n")
          .join("");
        return { ...response, stdout: renderText(stdout) };
      }
    }
    const output = entry?.outputSchema?.["x-cli-output"];
    if (
      !envelope.ok ||
      (output !== "value" && output !== "pretty") ||
      (output === "value" && json)
    )
      return response;
    const result = envelope.result;
    return {
      ...response,
      stdout:
        result === null
          ? ""
          : `${JSON.stringify(result, null, output === "pretty" ? 2 : 0)}\n`,
    };
  } catch (error) {
    if (error instanceof ForgeFailure)
      return respond(
        { ok: false, status: "FAIL", error: error.error, warnings: [] },
        text,
      );
    if (error instanceof SyntaxError)
      return respond(failure("INPUT_INVALID", "Expected valid JSON."), text);
    return respond(
      failure(
        "INPUT_INVALID",
        error instanceof Error ? error.message : "Invalid arguments.",
      ),
      text,
    );
  }
}
