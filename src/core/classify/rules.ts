import { SECRET_SHAPES } from "../../contract/secrets.ts";
import type { ClassificationLabel } from "./labels.ts";

export type RuleOrigin = "gitleaks" | "forge" | "pii";

export interface DetectorRuleDefinition {
  readonly id: string;
  readonly source: string;
  readonly embeddedSource?: string;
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

const JWT_PART = "eyJ[A-Za-z0-9_-]{10,}";
const JWT = `${JWT_PART}\\.${JWT_PART}\\.[A-Za-z0-9_-]{10,}`;
const JWT_SOURCE = `\\b(${JWT})\\b`;

const URL_PASSWORD_SOURCE =
  "\\b[A-Za-z][A-Za-z0-9+.-]*://[^\\s/@:]+:[^\\s/@]+@";

const EMBEDDED_START = String.raw`(?<=\w)`;
const JWT_START = String.raw`(?<=[\w-])`;
const JWT_CHAIN =
  JWT_START + `(${JWT}(?:\\.${JWT_PART}\\.[A-Za-z0-9_-]{10,})*)`;

const GITHUB_PAT = "github_pat_[a-zA-Z0-9]{22}_[a-zA-Z0-9]{59}";
const FCT_TOKEN = "fct_[0-9a-f]{16}\\.[A-Za-z0-9_-]{43}";
const SLACK_ANY = "xox[abcprs]-[0-9A-Za-z-]{10,}";
const STRIPE_PREFIX = "[sr]k_(?:live|test)_";
const NEXT_TOKEN = `(?:AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|${FCT_TOKEN}|${GITHUB_PAT}|gh[psour]_[A-Za-z0-9]{36}|sk-proj-[A-Za-z0-9_-]{40}|sk-[A-Za-z0-9]{48}(?![A-Za-z0-9])|xox[abcprs]-[0-9A-Za-z-]{10}|${STRIPE_PREFIX}[0-9A-Za-z]{24})`;
const GITHUB_TOKEN = "gh[psour]_[A-Za-z0-9]{36,}";
const PROJECT_KEY = "sk-proj-[A-Za-z0-9_-]{40,}";
const SLACK_BODY = "[0-9A-Za-z-]{10,48}";
const STRIPE_BODY = "[0-9A-Za-z]{24,}";
const TOKEN_END = `?(?=${NEXT_TOKEN}|[^0-9A-Za-z]|$)`;

function tokenRule(
  id: string,
  source: string,
  secretGroups: readonly number[],
  embeddedSource = source.replace("(?i)", "").replaceAll(String.raw`\b`, ""),
): DetectorRuleDefinition {
  return {
    ...gitleaksRule(id, source, secretGroups),
    embeddedSource,
  };
}

export const GITLEAKS_RULES: readonly DetectorRuleDefinition[] = [
  tokenRule("aws-access-key-id", "\\b(AKIA[0-9A-Z]{16})\\b", [1]),
  tokenRule("github-pat", String.raw`\b(${GITHUB_PAT})\b`, [1]),
  tokenRule(
    "github-token",
    "(?i)\\b(gh[pousr]_[a-zA-Z0-9_~+=-]{36,255})\\b",
    [1],
    `(${GITHUB_TOKEN})`,
  ),
  tokenRule("google-api-key", "\\b(AIza[0-9A-Za-z\\-_]{35})\\b", [1]),
  tokenRule("jwt", JWT_SOURCE, [1], JWT_CHAIN),
  tokenRule(
    "openai-api-key",
    "\\b(sk-(?:proj-)?[A-Za-z0-9\\-_]{20,})\\b",
    [1],
    EMBEDDED_START +
      `(${PROJECT_KEY}|sk-[A-Za-z0-9]{48}(?:(?![A-Za-z0-9])|(?=${NEXT_TOKEN}|eyJ[A-Za-z0-9_-]{10})))`,
  ),
  gitleaksRule(
    "private-key",
    "-----BEGIN[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----[\\s\\S]*?(?:-----END[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----|$)",
  ),
  tokenRule("slack-token", String.raw`\b(xox[baprs]-${SLACK_BODY})\b`, [1]),
  tokenRule(
    "stripe-key",
    String.raw`\b([sr]k_(?:live|test)_${STRIPE_BODY})\b`,
    [1],
  ),
  gitleaksRule(
    "telegram-bot-token",
    "(?:\\b|(?<=bot))[0-9]{8,10}:[A-Za-z0-9_-]{35}\\b",
  ),
  gitleaksRule("url-password", URL_PASSWORD_SOURCE),
  gitleaksRule(
    "generic-credential",
    "(?i)\\b(?:api[_-]?key|apikey|client[_-]?secret|access[_-]?token|private[_-]?key|credential|secret|token|password|passwd)(?:s|[_-]values?)?[\"'']?\\s*[:=]\\s*[\"'']?([^\\s\"'']{8,})[\"'']?",
    [1],
  ),
];

const NAMED_ASSIGNMENT =
  "(?:secret[_-]?key|api[_-]?key|access[_-]?token|private[_-]?key|password|passwd|secret|credential|token)(?:s|[_-]values?)?[\"'']?\\s*[:=]";

const NAMED_SOURCE =
  "(?i)\\b[\\w-]*" +
  NAMED_ASSIGNMENT +
  "\\s*(?:[\"'']([^\"'']{2,})[\"'']|([^\\s\"',;]+(?:,[^\\s\"',;]+)*))";

const COVERED_SHAPE_NAMES = new Set([
  "GitHub token",
  "model provider key",
  "Forge device credential",
  "bearer token",
]);

const SHAPE_RULES: readonly DetectorRuleDefinition[] = SECRET_SHAPES.filter(
  ([name]) => !COVERED_SHAPE_NAMES.has(name),
).map(([name, shape]) =>
  forgeRule(
    `forge/shape/${name.toLowerCase().replaceAll(" ", "-")}`,
    `${shape.flags.includes("i") ? "(?i)" : ""}${shape.source}`,
    name === "password in a URL" ? [1] : [],
  ),
);

export const FORGE_RULES: readonly DetectorRuleDefinition[] = [
  {
    ...forgeRule(
      "forge/token-prefix",
      "(?i)\\b(?:fct_|gh[psour]_|github_pat_|sk-|xox[abcprs]-|rk_live_|AKIA|AIza)[A-Za-z0-9_~+=-]{8,}",
    ),
    embeddedSource:
      `${FCT_TOKEN}|` +
      EMBEDDED_START +
      `(?:AIza[0-9A-Za-z_-]{35}|${PROJECT_KEY}|${GITHUB_TOKEN}|${GITHUB_PAT}|${SLACK_ANY}|rk_live_${STRIPE_BODY})`,
  },
  forgeRule("forge/named-secret", NAMED_SOURCE, [1, 2]),
  forgeRule(
    "forge/flag-secret",
    "(?i)(?<![\\w-])-(?=[\\w-]*(?:secret|token|password|passwd|api[_-]?key|credential|auth|pat))[\\w-]*(?:\\s*[:=]\\s*|\\s+)[\"']?([^\\s\"',;]{2,})",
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
  ...SHAPE_RULES,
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

export const SCAN_RULES: readonly DetectorRuleDefinition[] = [
  ...DETECTOR_RULES.flatMap((rule) =>
    rule.embeddedSource
      ? [rule, { ...rule, source: rule.embeddedSource }]
      : [rule],
  ),
  gitleaksRule("github-token", GITHUB_TOKEN + TOKEN_END),
  gitleaksRule("stripe-key", STRIPE_PREFIX + STRIPE_BODY + TOKEN_END),
  forgeRule("forge/token-prefix", FCT_TOKEN),
  forgeRule("forge/token-prefix", EMBEDDED_START + SLACK_ANY),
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

function candidatePattern(
  marker: string,
  run?: { char: RegExp; start: RegExp },
) {
  return class extends RegExp {
    private readonly searchFlags = this.flags.replace(/[dg]/g, "");
    private readonly markers = new RegExp(marker, this.searchFlags + "g");
    private readonly char = run && new RegExp(run.char, this.searchFlags);
    private readonly start =
      run && new RegExp(run.start, this.searchFlags + "y");
    private readonly anchored = new RegExp(this.source, this.flags + "y");

    override exec(text: string): RegExpExecArray | null {
      const from = this.global ? this.lastIndex : 0;
      this.markers.lastIndex = from;
      for (
        let hit = this.markers.exec(text);
        hit;
        hit = this.markers.exec(text)
      ) {
        let left = hit.index;
        if (this.char && this.start) {
          while (left > from && this.char.test(text[left - 1]!)) left--;
          const limit = this.markers.lastIndex - 1;
          while (left <= limit) {
            this.start.lastIndex = left;
            if (this.start.test(text)) break;
            left++;
          }
          if (left > limit) continue;
        }
        this.anchored.lastIndex = left;
        const match = this.anchored.exec(text);
        if (match) {
          if (this.global) this.lastIndex = this.anchored.lastIndex;
          return match;
        }
      }
      if (this.global) this.lastIndex = 0;
      return null;
    }
  };
}

const nameRun = { char: /[\w-]/, start: /\b/ };
const patterns = new Map<
  string,
  new (source: string, flags: string) => RegExp
>();
patterns.set(EMAIL_SOURCE, EmailPattern);
patterns.set(JWT_SOURCE, candidatePattern(String.raw`\beyJ[\w-]*`));
patterns.set(JWT_CHAIN, candidatePattern(JWT_START + String.raw`eyJ[\w-]*`));
patterns.set(
  URL_PASSWORD_SOURCE,
  candidatePattern("://", { char: /[A-Za-z0-9+.-]/, start: /\b[A-Za-z]/ }),
);
patterns.set(NAMED_SOURCE, candidatePattern(NAMED_ASSIGNMENT, nameRun));

export function compileRule(
  definition: DetectorRuleDefinition,
  extraFlags: string = "",
): CompiledRule {
  const translated = translatePattern(definition.source);
  const flags = new Set<string>([...translated.flags]);
  for (const flag of extraFlags) flags.add(flag);
  const Pattern = flags.has("y")
    ? RegExp
    : (patterns.get(definition.source) ?? RegExp);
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
