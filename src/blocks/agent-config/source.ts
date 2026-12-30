import { parseJsonWithUniqueNames } from "../../contract/json-unique-names.ts";
import { validateWithSchema, type JsonSchema } from "../../contract/schema.ts";
import {
  DEFAULT_PARSE_LIMITS,
  parseUntrustedJson,
} from "../../contract/untrusted.ts";
import type { ConfigCodecPort } from "../../ports/config-codec.ts";
import {
  below,
  scanText,
  secretShape,
  type ConfigProblem,
} from "../../contract/secrets.ts";

export const PIN_PATH = "bundle.pin.json";

export interface Source {
  readonly content: Uint8Array;
  readonly text: string | undefined;
}

export type ParsedSource =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly problems: readonly ConfigProblem[] };

function readSource(bytes: Uint8Array): Source {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { content: bytes, text: undefined };
  }
  if (text.includes("\0")) return { content: bytes, text: undefined };
  text = text.replaceAll("\r\n", "\n");
  return { content: new TextEncoder().encode(text), text };
}

function nameProblem(path: string): ConfigProblem | undefined {
  const at = "name";
  if (secretShape(path))
    return {
      code: "SECRET_FOUND",
      path: "[redacted]",
      at,
      message: "A file name contains a secret.",
    };
  const unsafe =
    /[\\:\p{Cc}]/u.test(path) ||
    path.split("/").some((part) => part === "" || /[. ]$/.test(part));
  return unsafe
    ? {
        code: "PATH_UNSAFE",
        path: "[redacted]",
        at,
        message: "Use portable file names inside the config folder.",
      }
    : undefined;
}

function scanSource(
  path: string,
  bytes: Uint8Array,
  source: Source,
): ConfigProblem[] {
  const text =
    source.text ?? new TextDecoder("latin1").decode(bytes).replaceAll("\0", "");
  const randomness = source.text !== undefined && path !== PIN_PATH;
  return scanText(path, text, randomness);
}

export function scanFileBytes(
  path: string,
  bytes: Uint8Array,
): ConfigProblem[] {
  return scanSource(path, bytes, readSource(bytes));
}

export function readSources(files: ReadonlyMap<string, Uint8Array>): {
  readonly sources: ReadonlyMap<string, Source>;
  readonly problems: readonly ConfigProblem[];
} {
  const sources = new Map<string, Source>();
  const problems: ConfigProblem[] = [];
  for (const [path, bytes] of files) {
    const named = nameProblem(path);
    if (named) {
      problems.push(named);
      continue;
    }
    const source = readSource(bytes);
    sources.set(path, source);
    problems.push(...scanSource(path, bytes, source));
  }
  return { sources, problems };
}

export function parseSource(
  path: string,
  text: string | undefined,
  schema: JsonSchema,
  codec: ConfigCodecPort,
): ParsedSource {
  const refuse = (code: string, at: string, message: string) => ({
    code,
    path,
    at,
    message,
  });
  if (text === undefined)
    return {
      ok: false,
      problems: [refuse("FILE_MISSING", "", "This text file does not exist.")],
    };
  let value: unknown;
  try {
    const json = path.endsWith(".json");
    const decoded = json
      ? parseUntrustedJson(text)
      : codec.decode(text, DEFAULT_PARSE_LIMITS);
    if (!decoded.ok) throw new Error(decoded.error.code);
    value = json ? parseJsonWithUniqueNames(text) : decoded.value;
  } catch {
    return {
      ok: false,
      problems: [refuse("FILE_INVALID", "", "This file cannot be parsed.")],
    };
  }
  const problems = validateWithSchema(schema, value, "redacted").map(
    ({ pointer, keyword }) =>
      refuse("FILE_INVALID", pointer, `The ${keyword} rule failed.`),
  );
  return problems.length > 0 ? { ok: false, problems } : { ok: true, value };
}

export function deniedProviderUses(
  path: string,
  policy: unknown,
  denied: readonly string[],
): ConfigProblem[] {
  const problems: ConfigProblem[] = [];
  const names = denied.map((name) => name.toLowerCase());
  const visit = (value: unknown, at: string): void => {
    if (typeof value === "string") {
      const used = value.toLowerCase();
      if (names.some((name) => used === name || used.startsWith(`${name}/`)))
        problems.push({
          code: "PROVIDER_DENIED",
          path,
          at,
          message: "This profile denies the provider named here.",
        });
    } else if (typeof value === "object" && value !== null) {
      for (const [key, child] of Object.entries(value))
        if (key !== "deniedProviders" && key !== "disabled")
          visit(child, below(at, key));
    }
  };
  visit(policy, "");
  return problems;
}
