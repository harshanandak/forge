import { rootedPaths } from "../../contract/rooted-paths.ts";
import { SECRET_SHAPES } from "../../contract/secrets.ts";

const MASK = "[redacted]";
const CREDENTIAL =
  /(?:fct_|gh[psour]_|github_pat_|sk-|xox[abcprs]-|rk_live_|AKIA|AIza)[a-z\d_-]+/gi;
const SHAPE_PATTERNS: readonly RegExp[] = SECRET_SHAPES.map(
  ([name, shape]) =>
    new RegExp(
      name === "private key"
        ? `${shape.source}-*`
        : name === "Forge device credential"
          ? `${shape.source}(?:\\.[\\w-]+)?`
          : name === "password in a URL"
            ? `${shape.source}[^\\s]*`
            : shape.source,
      `${shape.flags}g`,
    ),
);
const BASE64URL =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const JWT = /(?<![\w-])(?=([CDIe][\w-]*\.[\w-]+\.[\w-]*)(?![\w-]))/g;
const AUTHORIZATION = /\b(?:proxy-)?authorization\s*[:=]\s*\S.*$/gi;
const BASIC = /\bbasic\s+[a-z\d+/]+={0,2}(?=\s|[.,;)\]}]|$)/gi;
const SECRET_NAMES = [
  "secret access key",
  "secret key",
  "private key",
  "api key",
  "access token",
  "password",
  "passwd",
  "secret",
  "credential",
  "token",
];
const KEYS = SECRET_NAMES.map((name) =>
  name.replaceAll(" ", "(?:[_-]|\\s+)?"),
).join("|");
const NAME_PREFIX = "(?:\\w*_)?";
const FLAG_NAME = `${NAME_PREFIX}(?:${KEYS}|auth|pat)`;
const NAMED_HEAD = `\\b${NAME_PREFIX}(?:${KEYS})(?:\\s*[:=]\\s*|\\s+(?:is|was)\\s+)`;
const FLAG_HEAD = `(?<![\\w-])--?${FLAG_NAME}(?:\\s*[:=]\\s*|\\s+)`;
const BEARER_HEAD = "\\bbearer\\s+";
const DELIMITED_VALUE = `[,;]+(?!-(?!-?${FLAG_NAME}[:=]?(?=[\\s,;]|$)))(?![^\\s,;]*(?:${NAMED_HEAD}|${FLAG_HEAD}|${BEARER_HEAD})[^\\s,;])[^\\s,;]+`;
const VALUE = `(?:[^\\s,;]+|${DELIMITED_VALUE})(?:${DELIMITED_VALUE})*`;
const BEARER = new RegExp(
  `${BEARER_HEAD}[^\\s,;]+(?:${DELIMITED_VALUE})*`,
  "gi",
);
const QUOTED =
  /"(?:\\(?:.|$)|[^"\\])*(?:"|$)|(?<!\p{L})'(?:\\(?:.|$)|[^'\\])*(?:'|$)|`(?:\\(?:.|$)|[^`\\])*(?:`|$)/gu;
const EMAIL =
  /(?:"(?:\\.|[^"\\])*"|[\p{L}\p{N}.!#$%&'*+/=?^_`{|}~-]+)@(?:\[[^\]\r\n]+\]|[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*)/gu;
const NAMED_SECRET = new RegExp(`${NAMED_HEAD}${VALUE}`, "gi");
const FLAG_VALUE = new RegExp(`${FLAG_HEAD}${VALUE}`, "gi");
const ROOTED_PATHS = rootedPaths();
const UNROOTED_PATH =
  /(?<![^\s"'`<>{}=])[\p{L}\p{N}_][^\s"'`<>{}=:,;]*[\\/][^\s"'`<>{}=]+/giu;
const URI_PATH = /(?<![^\s"'`<>{}=])[a-z][a-z\d+.-]*:\/\/[^\s"'`<>{}=]+/giu;
const PASTED =
  /[\r\n\u0085\u2028\u2029]|[{}]|<[!?/a-z][^>]*>|^\s*(?:[A-Z_][A-Z0-9_]*\s*=|(?:import|export|function|const|let|var)\s)/u;
const ESCAPE = /%([0-7][a-f\d])|\\(?:u00|x)([0-7][a-f\d])/gi;
const QUOTED_PART = new RegExp("(" + QUOTED.source + ")", "gu");

function hasJwtHeader(token: string): boolean {
  let bits = 0;
  let buffer = 0;
  for (const character of token) {
    if (character === ".") return false;
    buffer = (buffer << 6) | BASE64URL.indexOf(character);
    bits += 6;
    if (bits < 8) continue;
    bits -= 8;
    const byte = (buffer >> bits) & 255;
    if (byte === 0x7b) return true;
    if (byte !== 0x20 && byte !== 9 && byte !== 10 && byte !== 13) return false;
  }
  return false;
}

export function normalizeReportText(value: string): string {
  return value
    .normalize("NFKC")
    .split(QUOTED_PART)
    .map((part, index) => {
      const delimiter = index % 2 === 0 ? undefined : part[0];
      return part.replace(
        ESCAPE,
        (_match, percent: string | undefined, escape: string | undefined) => {
          const decoded = String.fromCharCode(
            Number.parseInt(percent ?? escape ?? "", 16),
          );
          return delimiter && (decoded === delimiter || decoded === "\\")
            ? "\\" + decoded
            : decoded;
        },
      );
    })
    .join("")
    .replace(/\t/g, " ")
    .replace(/(?![\r\n\u0085])[\p{Cc}\p{Cf}]/gu, "")
    .normalize("NFKC");
}

export function redactReport(
  message: string,
  labels: readonly string[],
  privateDetail = false,
): string {
  if (!privateDetail && PASTED.test(message)) return MASK;
  const text = normalizeReportText(message);
  if (!privateDetail && PASTED.test(text)) return MASK;
  const patterns = [
    CREDENTIAL,
    ...SHAPE_PATTERNS,
    NAMED_SECRET,
    FLAG_VALUE,
    privateDetail ? new RegExp(AUTHORIZATION.source, "gim") : AUTHORIZATION,
    BASIC,
    BEARER,
    QUOTED,
    EMAIL,
    ...(privateDetail
      ? [/\b[a-z][a-z\d+.-]*:\/\/[^\s/:]*:[^\s]*@[^\s]*/giu]
      : [...ROOTED_PATHS, UNROOTED_PATH, URI_PATH]),
  ];
  for (const label of labels) {
    const literal = normalizeReportText(label);
    if (literal.trim())
      patterns.push(
        new RegExp(
          literal
            .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
            .replace(/\s+/g, "\\s+"),
          "giu",
        ),
      );
  }
  const spans: [start: number, end: number][] = [];
  if (privateDetail) {
    const block =
      /-----BEGIN ((?:(?:RSA|DSA|EC|OPENSSH|ENCRYPTED) )?PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----[\s\S]*?(?:-----END \1-----|$)/g;
    for (const match of text.matchAll(block))
      spans.push([match.index, match.index + match[0].length]);
    for (const line of text.matchAll(/[^\r\n\u0085\u2028\u2029]+/gu)) {
      if (PASTED.test(line[0]))
        spans.push([line.index, line.index + line[0].length]);
    }
  }
  for (const match of text.matchAll(JWT)) {
    const token = match[1]!;
    if (hasJwtHeader(token))
      spans.push([match.index, match.index + token.length]);
  }
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern))
      spans.push([match.index, match.index + match[0].length]);
  }
  spans.sort(([left], [right]) => left - right);
  let result = "";
  let end = 0;
  for (const [start, stop] of spans) {
    if (start > end || end === 0) result += text.slice(end, start) + MASK;
    end = Math.max(end, stop);
  }
  const masked = result + text.slice(end);
  return privateDetail ? masked : masked.replace(/\s+/gu, " ").trim() || MASK;
}
