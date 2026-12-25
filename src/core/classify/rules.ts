import type { ClassificationLabel } from "./labels.ts";

export type RuleOrigin = "gitleaks" | "forge" | "pii";

export interface DetectorRuleDefinition {
  readonly id: string;
  readonly source: string;
  readonly secretGroups: readonly number[];
  readonly floor: ClassificationLabel;
  readonly origin: RuleOrigin;
}

export interface CompiledRule {
  readonly definition: DetectorRuleDefinition;
  readonly pattern: RegExp;
}

export const GITLEAKS_SOURCE_URL: string =
  "https://github.com/gitleaks/gitleaks";

export const GITLEAKS_LICENSE_NAME: string = "MIT";

export const GITLEAKS_NOTICE: string =
  "Vendored subset of the gitleaks default rule table (MIT License, https://github.com/gitleaks/gitleaks). Gitleaks rules are written in Go RE2 syntax and translated to JavaScript RegExp syntax by compileRule in this module. Rule identifiers keep their gitleaks names. The subset is pinned here and adapted only where the source pattern needs a floor label or a secret group.";

function gitleaksRule(
  id: string,
  source: string,
  secretGroups: readonly number[] = [],
): DetectorRuleDefinition {
  return {
    id,
    source,
    secretGroups,
    floor: "secret-denied",
    origin: "gitleaks",
  };
}

function forgeRule(
  id: string,
  source: string,
  secretGroups: readonly number[] = [],
): DetectorRuleDefinition {
  return {
    id,
    source,
    secretGroups,
    floor: "secret-denied",
    origin: "forge",
  };
}

function piiRule(id: string, source: string): DetectorRuleDefinition {
  return {
    id,
    source,
    secretGroups: [],
    floor: "secret-denied",
    origin: "pii",
  };
}

export const GITLEAKS_RULES: readonly DetectorRuleDefinition[] = [
  gitleaksRule("aws-access-key-id", "\\b(AKIA[0-9A-Z]{16})\\b", [1]),
  gitleaksRule(
    "github-pat",
    "\\b(github_pat_[a-zA-Z0-9]{22}_[a-zA-Z0-9]{59})\\b",
    [1],
  ),
  gitleaksRule(
    "github-token",
    "(?i)\\b(gh[pousr]_[a-zA-Z0-9_~+=-]{36,255})\\b",
    [1],
  ),
  gitleaksRule("google-api-key", "\\b(AIza[0-9A-Za-z\\-_]{35})\\b", [1]),
  gitleaksRule(
    "jwt",
    "\\b(eyJ[A-Za-z0-9_-]{10,}\\.eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,})\\b",
    [1],
  ),
  gitleaksRule(
    "openai-api-key",
    "\\b(sk-(?:proj-)?[A-Za-z0-9\\-_]{20,})\\b",
    [1],
  ),
  gitleaksRule(
    "private-key",
    "-----BEGIN[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----[\\s\\S]*?(?:-----END[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----|$)",
  ),
  gitleaksRule("slack-token", "\\b(xox[baprs]-[0-9A-Za-z-]{10,48})\\b", [1]),
  gitleaksRule(
    "stripe-key",
    "\\b([sr]k_(?:live|test)_[0-9A-Za-z]{24,})\\b",
    [1],
  ),
  gitleaksRule(
    "telegram-bot-token",
    "(?:\\b|(?<=bot))[0-9]{8,10}:[A-Za-z0-9_-]{35}\\b",
  ),
  gitleaksRule(
    "url-password",
    "\\b[A-Za-z][A-Za-z0-9+.-]*://[^\\s/@:]+:[^\\s/@]+@",
  ),
  gitleaksRule(
    "generic-credential",
    "(?i)\\b(?:api[_-]?key|apikey|client[_-]?secret|access[_-]?token|private[_-]?key|credential|secret|token|password|passwd)(?:s|[_-]values?)?[\"'']?\\s*[:=]\\s*[\"'']?([^\\s\"'']{8,})[\"'']?",
    [1],
  ),
];

export const FORGE_RULES: readonly DetectorRuleDefinition[] = [
  forgeRule(
    "forge/token-prefix",
    "(?i)\\b(?:fct_|gh[psour]_|github_pat_|sk-|xox[abcprs]-|rk_live_|AKIA|AIza)[A-Za-z0-9_~+=-]{8,}",
  ),
  forgeRule(
    "forge/named-secret",
    "(?i)\\b[\\w-]*(?:secret[_-]?key|api[_-]?key|access[_-]?token|private[_-]?key|password|passwd|secret|credential|token)(?:s|[_-]values?)?[\"'']?\\s*[:=]\\s*(?:[\"'']([^\"'']{2,})[\"'']|([^\\s\"',;]+(?:,[^\\s\"',;]+)*))",
    [1, 2],
  ),
  forgeRule(
    "forge/flag-secret",
    "(?i)(?<![\\w-])--?[\\w-]*(?:secret|token|password|passwd|api[_-]?key|credential|auth|pat)[\\w-]*\\s*(?:[:=]\\s*|\\s+)[\"']?([^\\s\"',;]{2,})",
    [1],
  ),
  forgeRule("forge/bearer-token", "(?i)\\bBearer\\s+([^\\s\"',;]{2,})", [1]),
  forgeRule(
    "forge/basic-credentials",
    "(?i)\\bBasic\\s+([A-Za-z0-9+/]{4,}={0,2})",
    [1],
  ),
  forgeRule(
    "forge/authorization-header",
    "(?i)\\b(?:proxy-)?authorization\\s*[:=]\\s*([^\\r\\n]{2,})",
    [1],
  ),
];

const EMAIL_LOCAL = "[\\p{L}\\p{N}.!#$%&'*+/=?^_`{|}~-]+";

const EMAIL_SOURCE =
  EMAIL_LOCAL + "@[\\p{L}\\p{N}-]+(?:\\.[\\p{L}\\p{N}-]+)*\\.[A-Za-z]{2,}";

class EmailPattern extends RegExp {
  private readonly locals = new RegExp(EMAIL_LOCAL, "gu");
  private readonly address = new RegExp(this.source, this.flags + "y");

  override exec(text: string): RegExpExecArray | null {
    this.locals.lastIndex = this.global ? this.lastIndex : 0;
    for (let run = this.locals.exec(text); run; run = this.locals.exec(text)) {
      if (text[this.locals.lastIndex] !== "@") continue;
      this.address.lastIndex = run.index;
      const match = this.address.exec(text);
      if (match) {
        if (this.global) this.lastIndex = this.address.lastIndex;
        return match;
      }
    }
    if (this.global) this.lastIndex = 0;
    return null;
  }
}

export const PII_RULES: readonly DetectorRuleDefinition[] = [
  piiRule("pii/EMAIL_ADDRESS", EMAIL_SOURCE),
  piiRule(
    "pii/PHONE_NUMBER",
    "(?<![\\d+])(?:\\+?\\d{1,3}[\\s.-]?)?(?:\\(\\d{3}\\)|\\d{3})[\\s.-]\\d{3}[\\s.-]\\d{4}(?!\\d)",
  ),
];

export const DETECTOR_RULES: readonly DetectorRuleDefinition[] = [
  ...GITLEAKS_RULES,
  ...FORGE_RULES,
  ...PII_RULES,
];

const POSIX_CLASSES: Readonly<Record<string, string>> = {
  alpha: "A-Za-z",
  digit: "0-9",
  alnum: "A-Za-z0-9",
  xdigit: "A-Fa-f0-9",
  space: "\\t\\n\\v\\f\\r ",
  upper: "A-Z",
  lower: "a-z",
  word: "\\w",
  blank: " \\t",
  cntrl: "\\x00-\\x1F\\x7F",
  graph: "\\x21-\\x7E",
  print: "\\x20-\\x7E",
  punct: "!-/:-@\\[-`{-~",
};

const LEADING_FLAGS = /^\((\?[A-Za-z]*)(?:-([A-Za-z]*))?\)/;
const SCOPED_FLAGS = /\(\?([A-Za-z]*)(?:-([A-Za-z]*))?:/g;
const NAMED_GROUP = /\(\?P<([A-Za-z_][A-Za-z0-9_]*)>/g;
const POSIX_TOKEN = /\[:([A-Za-z]+):\]/g;
const SUPPORTED_FLAG_CHARS = "imsu";

function collectFlags(letters: string | undefined, into: Set<string>): void {
  for (const letter of letters ?? "") {
    if (!SUPPORTED_FLAG_CHARS.includes(letter)) {
      throw new Error(`unsupported RE2 flag ${letter}`);
    }
    into.add(letter);
  }
}

export function translatePattern(source: string): {
  readonly source: string;
  readonly flags: string;
} {
  const flags = new Set<string>();
  let rest = source;
  for (;;) {
    const leading = LEADING_FLAGS.exec(rest);
    if (leading === null) break;
    if ((leading[2]?.length ?? 0) > 0) {
      throw new Error("negated RE2 flags are unsupported");
    }
    collectFlags(leading[1]?.slice(1), flags);
    rest = rest.slice(leading[0].length);
  }
  rest = rest.replace(
    SCOPED_FLAGS,
    (_match, added: string, negated: string | undefined) => {
      if (added.length > 0 || (negated?.length ?? 0) > 0) {
        throw new Error("scoped RE2 flags are unsupported");
      }
      return "(?:";
    },
  );
  rest = rest.replace(NAMED_GROUP, (_match, name: string) => `(?<${name}>`);
  if (/\[:\^/.test(rest)) {
    throw new Error("unsupported RE2 negated POSIX character class");
  }
  rest = rest.replace(POSIX_TOKEN, (_token, name: string) => {
    const replacement = POSIX_CLASSES[name];
    if (replacement === undefined) {
      throw new Error(`unsupported RE2 POSIX character class ${name}`);
    }
    return replacement;
  });
  if (/\\P/.test(rest)) {
    throw new Error("unsupported RE2 unicode property negation");
  }
  if (/\\p(?!\{)/.test(rest)) {
    throw new Error("unsupported RE2 one-letter unicode property");
  }
  if (/\\p\{/.test(rest)) flags.add("u");
  return { source: rest, flags: [...flags].join("") };
}

export function compileRule(
  definition: DetectorRuleDefinition,
  extraFlags: string = "",
): CompiledRule {
  const translated = translatePattern(definition.source);
  const flags = new Set<string>([...translated.flags]);
  for (const flag of extraFlags) flags.add(flag);
  const Pattern =
    definition.source === EMAIL_SOURCE && !flags.has("y")
      ? EmailPattern
      : RegExp;
  return {
    definition,
    pattern: new Pattern(translated.source, [...flags].join("")),
  };
}

export function compileRules(
  definitions: readonly DetectorRuleDefinition[],
  extraFlags: string = "",
): readonly CompiledRule[] {
  if (definitions.length === 0) {
    throw new Error("detector rule definitions must not be empty");
  }
  return definitions.map((definition) => compileRule(definition, extraFlags));
}
