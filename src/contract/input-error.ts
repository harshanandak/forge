import type { ForgeError, OperationDocs } from "../generated/types.ts";
import type { SchemaObject, SchemaProblem } from "./schema.ts";
import { renderExample } from "./example.ts";
import { shownName, shownValue } from "./shown-input.ts";

function pointerNames(pointer: string): string[] {
  return pointer
    .split("/")
    .slice(1)
    .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"));
}

export function formatConfigProblem(
  path: string,
  message: string,
  fix: string,
  file = ".forge/config.yaml",
): string {
  return `${file}: ${path}: ${message}. Fix: ${fix}.`;
}

/** One renderer for transport input and document diagnostics. */
export function formatProblem(
  problem: SchemaProblem,
  value?: unknown,
  prefix?: string,
  file = ".forge/config.yaml",
  source?: string,
): string {
  if (source === undefined && arguments.length > 1) {
    const names = pointerNames(problem.pointer);
    let received = value;
    for (const segment of names)
      received =
        typeof received === "object" && received !== null
          ? (received as Readonly<Record<string, unknown>>)[segment]
          : undefined;
    problem = shownPlace(problem);
    const segments = pointerNames(problem.pointer);
    const path = [prefix, ...segments].filter(Boolean).join(".") || "/";
    const actual = shownValue(received, names);
    const message =
      problem.keyword === "type"
        ? problem.message.replace(/, got .*/, () => `, got ${actual}`)
        : `${problem.message}; got ${actual}`;
    const expectation = problem.message
      .replace(/, got .*/, "")
      .replace(/^expected /, "");
    const fix =
      problem.suggestion !== undefined
        ? problem.keyword === "additionalProperties"
          ? `did you mean ${problem.suggestion}? Rename ${segments.at(-1)} to ${problem.suggestion}`
          : `use ${JSON.stringify(problem.suggestion)}`
        : problem.keyword === "additionalProperties"
          ? `remove ${path}`
          : problem.keyword === "required"
            ? `add ${path}`
            : problem.keyword === "oneOf" || problem.keyword === "anyOf"
              ? `use one of the allowed shapes at ${path}`
              : `set ${path} to ${problem.keyword === "type" ? `a valid ${expectation}` : problem.keyword === "enum" || problem.keyword === "const" ? expectation : `a value that ${expectation}`}`;
    return formatConfigProblem(path, message, fix, file);
  }
  const field =
    pointerNames(problem.pointer).reduce(
      (name, part) =>
        /^\d+$/.test(part)
          ? `${name}[${part}]`
          : source !== undefined && !/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(part)
            ? `${name}[${JSON.stringify(part)}]`
            : `${name}${name ? "." : ""}${part}`,
      "",
    ) || "input";
  if (problem.keyword === "required") return `${field} is required`;
  if (problem.keyword === "type")
    return `${field} must be ${problem.expected === "string" ? "text" : (problem.expected ?? "a valid value")}; received ${receivedSummary(problem)}`;
  if (
    problem.keyword === "additionalProperties" &&
    problem.message === "contains an unknown property"
  )
    return `${field} contains an unknown property`;
  if (problem.keyword === "additionalProperties")
    return `Unknown field ${JSON.stringify(field)}${problem.suggestion === undefined ? "" : `; did you mean ${JSON.stringify(problem.suggestion)}?`}`;
  if (problem.message.startsWith("Unexpected argument "))
    return problem.message;
  return `${field} ${problem.message}`;
}

function safeReceived(received: string | undefined): string {
  if (received === undefined) return "missing";
  if (
    received === "missing" ||
    received === "[redacted]" ||
    received === "true" ||
    received === "false" ||
    received === "null" ||
    /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(received)
  )
    return received;
  return "[redacted]";
}

function receivedSummary({ message, received }: SchemaProblem): string {
  const shown = safeReceived(received);
  const type = /, got ([a-z]+)$/.exec(message)?.[1];
  return type !== undefined &&
    (received === undefined || shown === "[redacted]")
    ? type === "string"
      ? "text"
      : type
    : shown;
}

export function shownPlace<
  T extends {
    readonly pointer: string;
    readonly message: string;
    readonly expected?: string;
  },
>(problem: T): T {
  let { message } = problem;
  let hidden = false;
  const parts = pointerNames(problem.pointer).map((name) => {
    const shown = shownName(name);
    if (shown !== name) {
      hidden = true;
      message = message.replaceAll(name, () => shown);
    }
    return shown.replaceAll("~", "~0").replaceAll("/", "~1");
  });
  if (!hidden) return problem;
  return {
    ...problem,
    pointer: ["", ...parts].join("/"),
    message,
    ...(problem.expected === problem.message ? { expected: message } : {}),
  };
}

/** The validator owns the facts; every transport renders the same diagnostics and docs example. */
export function inputError(
  op: string,
  problems: readonly SchemaProblem[],
  docs?: OperationDocs,
  schema: SchemaObject = {},
  positions: readonly string[] = [],
  source?: string,
): ForgeError {
  const shown = problems.map(shownPlace);
  const fields = shown.map((problem) => ({
    pointer: problem.pointer,
    keyword: problem.keyword,
    message: problem.message,
    problem:
      problem.keyword === "required"
        ? "missing required"
        : problem.keyword === "type"
          ? "wrong type"
          : problem.keyword === "additionalProperties"
            ? "unknown property"
            : "not allowed",
    expected: problem.expected ?? problem.message,
    received: safeReceived(problem.received),
    ...(problem.suggestion === undefined
      ? {}
      : { suggestion: problem.suggestion }),
  }));
  const call =
    docs?.examples?.[0] === undefined
      ? undefined
      : renderExample(op, docs, schema, positions);
  return {
    code: "INPUT_INVALID",
    message: `Invalid input for ${op}:\n${shown.map((problem) => (source === undefined ? formatProblem(problem) : `${source}: ${formatProblem(problem, undefined, undefined, undefined, source)}`)).join("\n")}${call === undefined ? "" : `\nExample: ${call}`}`,
    retry: "never",
    observed: {
      problems: fields,
      ...(call === undefined ? {} : { example: call }),
    },
  };
}
