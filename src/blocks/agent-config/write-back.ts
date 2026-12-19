import { shellCommand, shellWords } from "./hook-targets.ts";
import type { HookInput } from "./orientation.ts";

type Fields = Record<string, unknown>;
type Receipt = { id: string; generation: number; writeBack?: true };

function fields(value: unknown): Fields {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  return value && typeof value === "object" ? (value as Fields) : {};
}

function failed(r: Fields): boolean {
  return Boolean(
    r.error ||
    r.is_error ||
    r.isError ||
    r.interrupted ||
    r.timedOut ||
    r.timed_out ||
    r.dryRun ||
    r.dry_run ||
    r["dry-run"] ||
    r.ok === false ||
    r.success === false ||
    [r.exitCode, r.exit_code].some((code) => code !== undefined && code !== 0),
  );
}

export function receipt(input: HookInput & Fields): Receipt | undefined {
  const name = input.tool_name ?? input.toolCall?.name ?? "";
  const args = input.tool_input ?? input.toolCall?.args ?? {};
  const command = shellCommand(name, args);
  const response = fields(input.tool_response ?? input.tool_result);
  const envelope = fields(
    response.structuredContent ?? response.stdout ?? response,
  );
  const result = fields(envelope.result);
  if (failed(input) || failed(response) || failed(envelope) || failed(result))
    return;
  let noun, verb, id;
  if (command !== undefined) {
    const words = shellWords(command);
    if (
      !words ||
      words.some((word) => /^(?:--dry-run|--help|-h)(?:=|$)/.test(word))
    )
      return;
    if (words[0]?.startsWith("FORGE_SESSION=")) words.shift();
    if (
      !/^(?:.*[\\/])?forge(?:-next)?(?:\.cmd|\.exe)?$/i.test(
        words.shift() ?? "",
      )
    )
      return;
    const positional = [];
    for (let i = 0; i < words.length; i++) {
      const word = words[i]!;
      if (word === "--json" || word === "--text") continue;
      if (word === "--input" || word.startsWith("--input=")) {
        const raw =
          word === "--input"
            ? words[++i]
            : word.slice(8).replace(/^(["'])(.*)\1$/s, "$2");
        id = raw === "-" ? result.id : fields(raw).id;
        if (!id) return;
      } else if (positional.length < 3) {
        if (word.startsWith("-")) return;
        positional.push(word);
      }
    }
    [noun, verb] = positional;
    id ??= positional[2];
  } else {
    const tool =
      /^(?:mcp__forge(?:-next)?__)?([\w-]+)_(claim|comment|close)$/.exec(name);
    if (!tool || typeof args !== "object" || failed(args)) return;
    [, noun, verb] = tool;
    id = args.id;
  }
  if (
    !noun ||
    !verb ||
    !/^(claim|comment|close)$/.test(verb) ||
    typeof id !== "string" ||
    !/^[\w.-]+$/.test(id)
  )
    return;
  if (envelope.op !== undefined && envelope.op !== noun + "." + verb) return;
  if (noun !== "issue" && envelope.op === undefined) return;
  if (envelope.ok !== true || result.id !== id) return;
  const generation =
    verb === "close" ? fields(result.lease).generation : result.generation;
  if (
    typeof generation === "number" &&
    Number.isSafeInteger(generation) &&
    generation > 0
  )
    return verb === "claim"
      ? { id, generation }
      : { id, generation, writeBack: true };
}

export type Claims = Map<string, { generation: number; written: boolean }>;

export function record(claims: Claims, event: Receipt): boolean {
  const current = claims.get(event.id);
  if (!event.writeBack) {
    if (current && current.generation >= event.generation) return false;
    claims.set(event.id, { generation: event.generation, written: false });
  } else {
    if (current?.generation !== event.generation || current.written)
      return false;
    current.written = true;
  }
  return true;
}
