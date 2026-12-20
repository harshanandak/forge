import { shellCommand, shellWords } from "./hook-targets.ts";
import type { HookInput } from "./orientation.ts";

type Fields = Record<string, unknown>;
type Receipt = { id: string; generation: number; writeBack?: true };
type Outcome = {
  id: string;
  verb: string;
  generation?: number;
  conflict: boolean;
};

const issueId = /^[a-z0-9]+(?:-[a-z0-9]+)*-\d+$/i;
const idToken = /^[\w.-]+$/;
const numberOf = (id: string): string => id.slice(id.lastIndexOf("-") + 1);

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

const failureFlags =
  "error is_error isError interrupted timedOut timed_out dryRun dry_run dry-run".split(
    " ",
  );

const booleanFlags = new Set(["--json", "--text", "--mcp"]);

function failed(r: Fields): boolean {
  return (
    failureFlags.some((key) => r[key]) ||
    r.ok === false ||
    r.success === false ||
    [r.exitCode, r.exit_code].some((code) => code !== undefined && code !== 0)
  );
}

export function outcome(input: HookInput & Fields): Outcome | undefined {
  const name = input.tool_name ?? input.toolCall?.name ?? "";
  const args = input.tool_input ?? input.toolCall?.args ?? {};
  const command = shellCommand(name, args);
  const response = fields(input.tool_response ?? input.tool_result);
  const envelope = fields(
    response.structuredContent ?? response.stdout ?? response,
  );
  const direct =
    command === undefined &&
    envelope.ok === undefined &&
    envelope.op === undefined;
  const result = direct ? envelope : fields(envelope.result);
  if ([input, response, envelope, result].some(failed)) return;
  let noun, verb;
  const ids: unknown[] = [];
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
      if (booleanFlags.has(word)) continue;
      if (word === "--input" || word.startsWith("--input=")) {
        const raw =
          word === "--input"
            ? words[++i]
            : word.slice(8).replace(/^(["'])(.*)\1$/s, "$2");
        const id = raw === "-" ? result.id : fields(raw).id;
        if (!id) return;
        ids.push(id);
      } else if (word === "--id" || word.startsWith("--id=")) {
        const raw =
          word === "--id"
            ? words[++i]
            : word.slice(5).replace(/^(["'])(.*)\1$/s, "$2");
        if (raw === undefined) return;
        ids.push(raw);
      } else if (word.startsWith("--") && positional.length >= 2) {
        if (!word.includes("=")) i++;
      } else if (positional.length < 3) {
        if (word.startsWith("-")) return;
        positional.push(word);
      }
    }
    [noun, verb] = positional;
    if (positional[2] !== undefined) ids.unshift(positional[2]);
  } else {
    const tool =
      /^(?:mcp__forge(?:-next)?__)?([\w-]+)_(claim|comment|close)$/.exec(name);
    if (!tool || typeof args !== "object" || failed(args)) return;
    [, noun, verb] = tool;
    ids.push(args.id);
  }
  if (!noun || !verb || !/^(claim|comment|close)$/.test(verb)) return;
  if (envelope.op !== undefined && envelope.op !== noun + "." + verb) return;
  if (noun !== "issue" && envelope.op === undefined) return;
  if (!(direct || envelope.ok === true)) return;
  if (typeof result.id !== "string" || !issueId.test(result.id)) return;
  const id = result.id.toLowerCase();
  const named = new Set(
    ids.map((value) =>
      typeof value === "string" && idToken.test(value)
        ? value.toLowerCase()
        : "",
    ),
  );
  const conflict = named.size > 1 || named.has("");
  const only = [...named][0];
  const mismatch =
    !conflict && only !== undefined && numberOf(only) !== numberOf(id);
  if (mismatch) return;
  const generation =
    verb === "close" ? fields(result.lease).generation : result.generation;
  return {
    id,
    verb,
    ...(typeof generation === "number" &&
    Number.isSafeInteger(generation) &&
    generation > 0
      ? { generation }
      : {}),
    conflict: conflict || named.size === 0,
  };
}

function toReceipt(found: Outcome | undefined): Receipt | undefined {
  if (found?.generation === undefined) return;
  if (found.verb === "claim")
    return { id: found.id, generation: found.generation };
  if (found.conflict) return;
  return { id: found.id, generation: found.generation, writeBack: true };
}

export function receipt(input: HookInput & Fields): Receipt | undefined {
  return toReceipt(outcome(input));
}

export function settle(
  claims: Claims,
  found: Outcome | undefined,
  live: number | null | undefined,
): boolean {
  if (!found) return false;
  const event = toReceipt(found);
  if (event && record(claims, event)) return true;
  const current = claims.get(found.id);
  if (found.verb === "claim" || found.conflict || !current || current.written)
    return false;
  const superseded =
    found.generation !== undefined
      ? found.generation > current.generation
      : live !== null && (live === undefined || live > current.generation);
  if (!superseded) return false;
  current.written = true;
  return true;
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
