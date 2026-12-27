export interface ConfigProblem {
  readonly code: string;
  readonly path: string;
  readonly at: string;
  readonly message: string;
}

const SHAPES: readonly (readonly [name: string, shape: RegExp])[] = [
  ["private key", /-----BEGIN [A-Z ]{0,40}PRIVATE KEY/],
  ["AWS access key", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ["GitHub token", /\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}/],
  ["GitLab token", /\bglpat-[\w-]{16,}/],
  ["model provider key", /\bsk-[\w-]{20,}/],
  ["Slack token", /\bx(?:ox[a-z]|app)-[\w-]{10,}/],
  ["Stripe key", /\b(?:[rs]k_(?:live|test)_|whsec_)[A-Za-z0-9]{16,}/],
  ["Google key", /\b(?:AIza[\w-]{30,}|GOCSPX-[\w-]{20,})/],
  ["package registry token", /\bnpm_[A-Za-z0-9]{30,}/],
  ["Hugging Face token", /\bhf_[A-Za-z0-9]{20,}/],
  ["SendGrid key", /\bSG\.[\w-]{16,64}\.[\w-]{16,}/],
  ["Doppler token", /\bdp\.[a-z]{2,6}\.[\w.-]{20,}/],
  ["Forge device credential", /\bfct_[\w-]{16,}/i],
  ["JSON web token", /\beyJ[\w-]{8,4096}\.[\w-]{8,}(?:\.[\w-]+)?/],
  [
    "password in a URL",
    /:\/\/[^\s/:@$<{"'`]{0,256}:([^\s/@$<{"'`]{1,256})@[a-z\d]/i,
  ],
  ["bearer token", /\bbearer\s{1,9}(?=[a-z.~+/_-]{0,256}\d)([\w.~+/-]{20,})/i],
];
const IN_QUERY =
  /[?&](?:api[_-]?key|key|(?:access[_-]?)?token|secret|password)=([^&\s"'`$<{]{8,})/i;
const IN_ENVIRONMENT =
  /\b[A-Z\d_]{0,60}(?:TOKEN|SECRET|PASSWORD|KEY)=(?=[A-Za-z+/_.-]{0,256}\d)([\w+/.-]{12,})/;
const ASSIGNED =
  /(?:api[_-]?key|access[_-]?key|private[_-]?key|token|secret|passw(?:or)?d)["']?\s{0,9}[:=]\s{0,9}(["'])(?=[^"'\s\d]{0,256}\d)([\w.~+/=!@#%^&*-]{16,512})\1/i;
const CANDIDATE = /[A-Za-z0-9+_-]{24,}/g;
const KNOWN_IDENTIFIER =
  /sha(?:256|384|512)-[A-Za-z0-9+/]+=*|[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/gi;
const RANDOM_BITS_PER_CHARACTER = 4.1;
export const secretShapePolicy: readonly string[] = [
  ...SHAPES.map(([, pattern]) => pattern),
  IN_QUERY,
  IN_ENVIRONMENT,
  ASSIGNED,
  CANDIDATE,
  KNOWN_IDENTIFIER,
]
  .map(String)
  .concat(String(RANDOM_BITS_PER_CHARACTER));
const GLOBAL_PATTERNS: readonly (readonly [name: string, shape: RegExp])[] = (
  [
    ...SHAPES,
    ["literal credential", ASSIGNED],
    ["environment", IN_ENVIRONMENT],
    ["query", IN_QUERY],
  ] as const
).map(([rule, pattern]) => [rule, new RegExp(pattern, pattern.flags + "g")]);
const CREDENTIAL_NAME =
  /(?:token|secret|password|passwd|passphrase|apikey|accesskey|privatekey|secretkey|credentials?|authorization|cookie)$/;
export const SECRET_REF: RegExp =
  /^(?:Bearer |-{0,2}[A-Za-z][\w-]*=)?(secret:\/\/([a-z\d][a-z\d-]*)\/[A-Za-z\d][A-Za-z\d_-]*)$/;
const INLINE_SETTING = /^-{0,2}([A-Za-z][\w-]*)=./;
const URI_SCHEME = /^([a-z][a-z\d+.-]*):\/\//i;
const PLAIN_SCHEMES = ["http", "https", "ws", "wss", "ssh", "git+https"];

function looksRandom(word: string): boolean {
  if (!/[a-z]/.test(word) || !/[A-Z]/.test(word) || !/\d/.test(word))
    return false;
  const counts = new Map<string, number>();
  for (const character of word)
    counts.set(character, (counts.get(character) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values())
    bits -= (count / word.length) * Math.log2(count / word.length);
  return bits >= RANDOM_BITS_PER_CHARACTER;
}

export function secretShape(
  line: string,
  randomness = true,
  values?: (rule: string, value: string) => void,
): string | undefined {
  if (values) {
    const name = secretShape(line, randomness);
    if (!name) return undefined;
    for (const [rule, pattern] of GLOBAL_PATTERNS) {
      for (const match of line.matchAll(pattern))
        values(rule, match[2] ?? match[1] ?? match[0]);
    }
    if (randomness)
      for (const word of line.replace(KNOWN_IDENTIFIER, " ").match(CANDIDATE) ??
        [])
        if (looksRandom(word)) values("random-looking value", word);
    return name;
  }
  const known = SHAPES.find(([, shape]) => shape.test(line));
  if (known) return known[0];
  if ([ASSIGNED, IN_ENVIRONMENT, IN_QUERY].some((form) => form.test(line)))
    return "literal credential";
  if (!randomness) return undefined;
  const words = line.replace(KNOWN_IDENTIFIER, " ").match(CANDIDATE) ?? [];
  return words.some(looksRandom) ? "random-looking value" : undefined;
}

export function redactPathSecrets(path: string): string {
  return path
    .split("/")
    .map((part) => {
      const label = /^(-{0,2}[A-Za-z][\w-]*)=/.exec(part)?.[1];
      if (label && isCredentialName(label) && secretShape(label) === undefined)
        return `${label}=[redacted]`;
      return secretShape(part) === undefined ? part : "[redacted]";
    })
    .join("/");
}

export function scanText(
  path: string,
  text: string,
  randomness: boolean,
): ConfigProblem[] {
  return text.split("\n").flatMap((line, index) => {
    const found = secretShape(line, randomness);
    if (!found) return [];
    const at = `line ${index + 1}`;
    const message = `This line contains a ${found}.`;
    return [{ code: "SECRET_FOUND", path, at, message }];
  });
}

export function isCredentialName(name: string): boolean {
  return CREDENTIAL_NAME.test(name.toLowerCase().replace(/[^a-z\d]/g, ""));
}

export function below(at: string, key: string): string {
  const plain = /^[\w.-]{1,64}$/.test(key) && secretShape(key) === undefined;
  return `${at}/${plain ? key : "[redacted]"}`;
}

export function checkReferences(
  path: string,
  root: unknown,
  profile: string,
  refs: Set<string>,
): ConfigProblem[] {
  const problems: ConfigProblem[] = [];
  const refuse = (at: string) => {
    const message = `Use secret://${profile}/<name> here.`;
    problems.push({ code: "SECRET_REFERENCE", path, at, message });
  };
  const visit = (value: unknown, at: string, credential: boolean): void => {
    if (typeof value === "string") {
      const ref = SECRET_REF.exec(value);
      const inline = INLINE_SETTING.exec(value)?.[1] ?? "";
      const scheme = URI_SCHEME.exec(value)?.[1]?.toLowerCase();
      if (ref?.[1] && ref[2] === profile) refs.add(ref[1]);
      else if (
        credential ||
        isCredentialName(inline) ||
        secretShape(value) !== undefined ||
        value.includes("secret://") ||
        (scheme !== undefined && !PLAIN_SCHEMES.includes(scheme))
      )
        refuse(at);
    } else if (typeof value === "number") {
      if (credential) refuse(at);
    } else if (Array.isArray(value)) {
      const items: unknown[] = value;
      for (const [index, child] of items.entries()) {
        const before = items[index - 1];
        const named =
          typeof before === "string" &&
          before.startsWith("-") &&
          isCredentialName(before);
        visit(child, `${at}/${index}`, credential || named);
      }
    } else if (typeof value === "object" && value !== null) {
      for (const [key, child] of Object.entries(value)) {
        if (secretShape(key) !== undefined) refuse(below(at, key));
        visit(child, below(at, key), credential || isCredentialName(key));
      }
    }
  };
  visit(root, "", false);
  return problems;
}
