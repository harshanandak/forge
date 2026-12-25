const SHAPES: readonly (readonly [name: string, shape: RegExp])[] = [
  ["private key", /-----BEGIN [A-Z ]{0,40}PRIVATE KEY/],
  ["AWS access key", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ["GitHub token", /\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20}/],
  ["GitLab token", /\bglpat-[\w-]{16}/],
  ["model provider key", /\bsk-[\w-]{20}/],
  ["Slack token", /\bx(?:ox[a-z]|app)-[\w-]{10}/],
  ["Stripe key", /\b(?:[rs]k_(?:live|test)_|whsec_)[A-Za-z0-9]{16}/],
  ["Google key", /\b(?:AIza[\w-]{30}|GOCSPX-[\w-]{20})/],
  ["package registry token", /\bnpm_[A-Za-z0-9]{30}/],
  ["Hugging Face token", /\bhf_[A-Za-z0-9]{20}/],
  ["SendGrid key", /\bSG\.[\w-]{16,64}\.[\w-]{16}/],
  ["Doppler token", /\bdp\.[a-z]{2,6}\.[\w.-]{20}/],
  ["Forge device credential", /\bfct_[\w-]{16}/i],
  ["JSON web token", /\beyJ[\w-]{8,4096}\.[\w-]{8}/],
  [
    "password in a URL",
    /:\/\/[^\s/:@$<{"'`]{0,256}:[^\s/@$<{"'`]{1,256}@[a-z\d]/i,
  ],
  ["bearer token", /\bbearer\s{1,9}(?=[a-z.~+/_-]{0,256}\d)[\w.~+/-]{20}/i],
];
const IN_QUERY =
  /[?&](?:api[_-]?key|key|(?:access[_-]?)?token|secret|password)=[^&\s"'`$<{]{8}/i;
const IN_ENVIRONMENT =
  /\b[A-Z\d_]{0,60}(?:TOKEN|SECRET|PASSWORD|KEY)=(?=[A-Za-z+/_.-]{0,256}\d)[\w+/.-]{12}/;
const ASSIGNED =
  /(?:api[_-]?key|access[_-]?key|private[_-]?key|token|secret|passw(?:or)?d)["']?\s{0,9}[:=]\s{0,9}(["'])(?=[^"'\s\d]{0,256}\d)[\w.~+/=!@#%^&*-]{16,512}\1/i;
const CANDIDATE = /[A-Za-z0-9+_-]{24,}/g;
const KNOWN_IDENTIFIER =
  /sha(?:256|384|512)-[A-Za-z0-9+/]+=*|[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/gi;
const RANDOM_BITS_PER_CHARACTER = 4.1;
const CREDENTIAL_NAME =
  /(?:token|secret|password|passwd|passphrase|apikey|accesskey|privatekey|secretkey|credentials?|authorization|cookie)$/;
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
): string | undefined {
  const known = SHAPES.find(([, shape]) => shape.test(line));
  if (known) return known[0];
  if ([ASSIGNED, IN_ENVIRONMENT, IN_QUERY].some((form) => form.test(line)))
    return "literal credential";
  if (!randomness) return undefined;
  const words = line.replace(KNOWN_IDENTIFIER, " ").match(CANDIDATE) ?? [];
  return words.some(looksRandom) ? "random-looking value" : undefined;
}

export function isCredentialName(name: string): boolean {
  return CREDENTIAL_NAME.test(name.toLowerCase().replace(/[^a-z\d]/g, ""));
}
