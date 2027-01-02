import { escapeDisplayText } from "../contract/display-text.ts";
import type {
  FailureEnvelope,
  ResultEnvelope,
  UpgradeHint,
} from "../generated/types.ts";

function isUpgradeHint(value: unknown): value is UpgradeHint {
  if (
    typeof value !== "object" ||
    value === null ||
    !("running" in value) ||
    !("required" in value) ||
    typeof value.required !== "string" ||
    !("command" in value) ||
    typeof value.command !== "string" ||
    !("cwd" in value) ||
    (value.cwd !== null && typeof value.cwd !== "string")
  )
    return false;
  const running = value.running;
  return (
    typeof running === "object" &&
    running !== null &&
    "version" in running &&
    typeof running.version === "string" &&
    "commit" in running &&
    (running.commit === null || typeof running.commit === "string") &&
    "dirty" in running &&
    typeof running.dirty === "boolean"
  );
}

function displayText(text: string): string {
  return escapeDisplayText(text);
}

function displayMessage<T extends { readonly message: string }>(value: T): T {
  return { ...value, message: displayText(value.message) };
}

export function displayEnvelope(envelope: ResultEnvelope): ResultEnvelope {
  const warnings = envelope.warnings.map(displayMessage);
  if (envelope.ok) return { ...envelope, warnings };
  const { repair, message, hint } = envelope.error;
  const guided =
    repair?.trim() ||
    /\bforge (?:--help|[a-z][\w-]* [a-z][\w-]*)\b/.test(message) ||
    (typeof hint === "object" && hint.command);
  const next =
    envelope.error.retry === "safe"
      ? "Run the same forge command again."
      : undefined;
  return {
    ...envelope,
    error: {
      ...displayMessage(envelope.error),
      ...(guided || next === undefined ? {} : { repair: next }),
      disposition: {
        retry: envelope.error.retry === "safe" ? "safe" : "unsafe",
      },
    },
    warnings,
  };
}

export function failure(
  code: string,
  message: string,
  suggest: readonly string[] = [],
): FailureEnvelope {
  return {
    ok: false,
    status: "FAIL",
    error: {
      code,
      message: displayText(message),
      retry: "never",
      ...(suggest.length === 0 ? {} : { suggest }),
    },
    warnings: [],
  };
}

/** A single policy for CLI and hook callers; MCP carries the same envelope unchanged. */
export function exitCode(result: ResultEnvelope): number {
  if (result.ok) return 0;
  if (result.status === "INCOMPLETE") return 2;
  switch (result.error.code) {
    case "UNKNOWN_COMMAND":
    case "NOT_FOUND":
      return 3;
    case "INPUT_CONFLICT":
    case "REVISION_CONFLICT":
    case "LEASE_HELD":
    case "LEASE_STALE":
    case "LEASE_NOT_HELD":
    case "LEASE_EXPIRED":
      return 4;
    case "INPUT_INVALID":
    case "CONTEXT_MISSING":
      return 6;
    default:
      return 1;
  }
}

export function renderText(value: unknown, depth = 0): string {
  if (value === null || typeof value !== "object")
    return displayText(String(value));
  const indent = "  ".repeat(depth);
  return Object.entries(value)
    .map(([key, child]) => {
      if (key === "hint" && isUpgradeHint(child)) {
        const hint = child;
        const literal = (text: string): string =>
          displayText(text).replaceAll("\n", "\\n");
        return `${indent}hint: ${literal(`Running Forge ${hint.running.version} (${hint.running.commit ?? "unbuilt"}${hint.running.dirty ? "+dirty" : ""}); repo needs ${hint.required}`)}${hint.cwd === null ? "" : `\n${indent}In ${literal(hint.cwd)},`}\n${indent}run: ${literal(hint.command)}`;
      }
      const nested = child !== null && typeof child === "object";
      return `${indent}${displayText(key)}:${nested ? "\n" : " "}${renderText(child, nested ? depth + 1 : 0)}`;
    })
    .join("\n");
}

export interface SurfaceResponse {
  readonly envelope: ResultEnvelope;
  readonly stdout: string;
  readonly stderr?: string;
  readonly exitCode: number;
}

export function respond(
  envelope: ResultEnvelope,
  text = false,
): SurfaceResponse {
  envelope = displayEnvelope(envelope);
  let plain = envelope;
  if (text && envelope.local && envelope.ok) {
    const result = envelope.result as { items?: { id: string }[] };
    if (Array.isArray(result?.items)) {
      const items = result.items.map((item) => {
        const note = envelope.local?.find((n) => n.id === item.id);
        return note ? { ...item, local: note.message } : item;
      });
      const { local, ...rest } = envelope;
      const remaining = local.filter((n) => !n.id);
      plain = {
        ...rest,
        result: { ...result, items },
        ...(remaining.length ? { local: remaining } : {}),
      };
    }
  }
  return {
    envelope,
    stdout: `${text ? renderText(plain) : JSON.stringify(envelope)}\n`,
    exitCode: exitCode(envelope),
  };
}
