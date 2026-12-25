// Refuses a deploy that would put placeholders or a missing value on the live Worker. Run from cloud/:
//   node scripts/preflight.mjs --config wrangler.local.jsonc
// The local checks run first and call nothing. Only then does it ask the pinned wrangler (never to
// deploy) for secret names and KV namespace ids. It prints fixed reasons, never values or the text of
// an error or of wrangler's output. FORGE_WRANGLER
// replaces the wrangler script, which CI uses to count calls.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SECRETS = [
  "DEVICE_LOGIN_HMAC_KEY",
  "ADMIN_TOKEN",
  "V3_SEAL_KEY",
  "CLOUD_KEK_CURRENT",
  "CLOUD_KMS_ACCESS_KEY_ID",
  "CLOUD_KMS_SECRET_ACCESS_KEY",
  "CLERK_SECRET_KEY",
  "GITHUB_APP_PRIVATE_KEY",
];
const FAKE =
  /[<>]|example|replace|placeholder|public-client-id|worker\.workers\.dev|your-/i;
const HEX32 = /^(?!(.)\1*$)[0-9a-f]{32}$/;
// Policy lives here: which vars are required, and that none is a placeholder. The Worker's own rules (readOAuthConfig,
// the project name, the work block's idPrefix) run below, not copies. The OAuth rules run at the origin of
// CLERK_REDIRECT_URI; the deployed origin is not known here, and the deploy smoke checks verify the real one.
const VARS = [
  "CLERK_ISSUER",
  "CLERK_CLIENT_ID",
  "CLERK_REDIRECT_URI",
  "FORGE_API_RESOURCE",
  "OAUTH_TIMEOUT_MS",
  "FORGE_OAUTH_REDIRECTS",
  "FORGE_OWNER_SUBJECT",
  "FORGE_CLOUD_PROJECT",
  "FORGE_CLOUD_ID_PREFIX",
];
const GITHUB_VARS = [
  "GITHUB_APP_ID",
  "GITHUB_APP_INSTALLATION_ID",
  "GITHUB_REPOSITORY_ID",
  "GITHUB_REPOSITORY",
  "GITHUB_MERGE_POLICY",
];
const sorted = (_key, v) =>
  v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => (x < y ? -1 : 1)))
    : v;
const kvs = (c) => (Array.isArray(c.kv_namespaces) ? c.kv_namespaces : []);
const r2s = (c) =>
  (Array.isArray(c.r2_buckets) ? c.r2_buckets : []).filter(
    (b) => b?.binding !== "FORGE_V3_PORTABLE_R2",
  );
const fixed = (c) =>
  JSON.stringify(
    {
      ...c,
      account_id: 0,
      name: 0,
      vars: 0,
      r2_buckets: r2s(c),
      kv_namespaces: kvs(c).map((n) => ({ ...n, id: 0 })),
    },
    sorted,
  );
const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const jsonc = (text) =>
  JSON.parse(
    text
      .replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m) =>
        m[0] === '"' ? m : "",
      )
      .replace(/,(\s*[}\]])/g, "$1"),
  );

const problems = [];
const bad = (message) => problems.push(message);
let rules;
try {
  const [
    oauth,
    name,
    selector,
    schema,
    work,
    clerkMcp,
    poppy,
    mergePolicy,
    formatGuard,
    githubCredential,
  ] = await Promise.all([
    import("../src/adapters/workers-oauth/config.ts"),
    import("../src/project-name.ts"),
    import("../src/v3-selector.ts"),
    import("../../src/contract/schema.ts"),
    import("../../src/blocks/work/schemas/config.json", {
      with: { type: "json" },
    }),
    import("../src/clerk-mcp.ts"),
    import("../src/poppy.ts"),
    import("../src/merge-policy.ts"),
    import("../src/format-guard.ts"),
    import("../src/github-app-credential.ts"),
  ]);
  rules = {
    ...oauth,
    ...name,
    ...selector,
    ...schema,
    ...clerkMcp,
    ...poppy,
    ...mergePolicy,
    ...formatGuard,
    ...githubCredential,
    idPrefix: work.default.properties.idPrefix,
  };
} catch {
  bad("the Worker's config rules could not be loaded");
}
const flag = process.argv.indexOf("--config");
const path = flag > 0 ? process.argv[flag + 1] : undefined;
let config;
let githubConfigured = false;
if (!path || /example/i.test(path))
  bad("pass --config <your local config>, not the example");
else
  try {
    config = jsonc(readFileSync(path, "utf8"));
    if (!config || typeof config !== "object" || Array.isArray(config))
      throw new Error("not an object");
  } catch {
    config = undefined;
    // A fixed message: the parser's own text can quote the file, and the file can hold a secret.
    bad("the config could not be read or parsed");
  }
if (config) {
  const example = jsonc(
    readFileSync(here("../wrangler.example.jsonc"), "utf8"),
  );
  const real = (value, shape) =>
    typeof value === "string" && !FAKE.test(value) && shape.test(value);
  if (!real(config.account_id, HEX32))
    bad("account_id is missing, a placeholder or invalid");
  if (!real(config.name, /^[a-z0-9][a-z0-9-]{0,62}$/))
    bad("name is missing, a placeholder or invalid");
  const kv = kvs(config).find((n) => n?.binding === "OAUTH_KV");
  if (!real(kv?.id, HEX32))
    bad("OAUTH_KV needs the id of an existing namespace");
  const portableBucket = (
    Array.isArray(config.r2_buckets) ? config.r2_buckets : []
  ).find((b) => b?.binding === "FORGE_V3_PORTABLE_R2");
  if (
    portableBucket !== undefined &&
    !real(portableBucket.bucket_name, /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/)
  )
    bad("FORGE_V3_PORTABLE_R2 needs a valid bucket name");
  const vars =
    config.vars &&
    typeof config.vars === "object" &&
    !Array.isArray(config.vars)
      ? config.vars
      : {};
  const flawed = new Set();
  for (const name of VARS) {
    const value = vars[name];
    // Only the redirects may be omitted. An id prefix can be any valid word, so it skips the placeholder test.
    if (
      value === undefined
        ? name !== "FORGE_OAUTH_REDIRECTS"
        : typeof value !== "string" ||
          (name !== "FORGE_CLOUD_ID_PREFIX" && FAKE.test(value))
    )
      flawed.add(name);
  }
  // A rule that throws, for any reason, refuses a var. Only a var's name is used, never the error's text.
  const unless = (name, ok) => {
    try {
      if (rules && !ok(vars[name])) flawed.add(name);
    } catch (error) {
      flawed.add(
        error instanceof rules.OAuthConfigError ? error.variable : name,
      );
    }
  };
  unless("FORGE_CLOUD_PROJECT", (v) => rules.isProjectName(v));
  unless(
    "CLERK_PUBLISHABLE_KEY",
    (v) => v === undefined || rules.isClerkPublishableKey(v),
  );
  unless(
    "POPPY_BROWSER_SESSION_ENDPOINT",
    (v) =>
      v === undefined ||
      (typeof v === "string" &&
        !FAKE.test(v) &&
        rules.isPoppyBrowserSessionEndpoint(v)),
  );
  unless(
    "FORGE_CLOUD_ID_PREFIX",
    (v) => rules.validateWithSchema(rules.idPrefix, v).length === 0,
  );
  unless(
    "FORGE_CLOUD_ID_PREFIXES",
    (v) =>
      v === undefined ||
      (typeof v === "string" &&
        v.split(",").every((pair) => {
          const [name] = pair.split("=");
          return (
            rules.isAdmitted(vars, name) &&
            rules.validateWithSchema(
              rules.idPrefix,
              rules.idPrefixOf(vars, name),
            ).length === 0
          );
        })),
  );
  // readOAuthConfig names the first var it refuses; a callback that is not a URL throws something else.
  unless("CLERK_REDIRECT_URI", (uri) => {
    rules.readOAuthConfig(vars, new URL(uri).origin);
    return true;
  });
  const v3 = rules
    ? rules.parseV3Projects(vars.FORGE_V3_PROJECTS)
    : { names: [] };
  if (v3.reason !== undefined) bad("var FORGE_V3_PROJECTS is invalid");
  else if (
    v3.names.length > 0 &&
    !rules.isAdmitted(vars, vars.FORGE_CLOUD_PROJECT)
  )
    bad("var FORGE_V3_PROJECTS must include FORGE_CLOUD_PROJECT");
  const hasMergePolicies = vars.FORGE_MERGE_POLICIES !== undefined;
  githubConfigured =
    hasMergePolicies || GITHUB_VARS.some((name) => vars[name] !== undefined);
  if (githubConfigured) {
    unless("GITHUB_APP_ID", (v) => rules.bindingId(v) !== undefined);
    unless(
      "GITHUB_APP_INSTALLATION_ID",
      (v) => rules.bindingId(v) !== undefined,
    );
    if (!hasMergePolicies) {
      unless("GITHUB_REPOSITORY_ID", (v) => rules.bindingId(v) !== undefined);
      unless(
        "GITHUB_REPOSITORY",
        (v) =>
          typeof v === "string" &&
          !FAKE.test(v) &&
          rules.parseRepositorySlug(v) !== undefined,
      );
      unless(
        "GITHUB_MERGE_POLICY",
        (v) =>
          typeof v === "string" &&
          !FAKE.test(v) &&
          (flawed.has("GITHUB_REPOSITORY_ID") ||
            rules.readMergePolicyPreimage({
              ...vars,
              GITHUB_REPOSITORY: undefined,
            }).ok),
      );
    }
  }
  if (rules && hasMergePolicies && !rules.validateMergePolicies(vars))
    bad("var FORGE_MERGE_POLICIES is invalid");
  if (rules && vars.FORGE_CLOUD_MIN_FORMAT_VERSION !== undefined) {
    const guard = rules.checkIngressFormat(vars);
    if (!guard.ok)
      bad(
        guard.reason === "binary_too_old"
          ? "var FORGE_CLOUD_MIN_FORMAT_VERSION exceeds this Worker binary format version"
          : "var FORGE_CLOUD_MIN_FORMAT_VERSION is invalid",
      );
  }
  for (const name of flawed)
    bad(`var ${name} is missing, a placeholder or invalid`);
  for (const name of Object.keys(config.vars ?? {}))
    if (SECRETS.includes(name))
      bad(`${name} is a secret and must not be a var`);
  if (fixed(config) !== fixed(example))
    bad(
      "the config differs from the example outside account_id, name, vars and the OAUTH_KV id",
    );
  if (problems.length === 0) {
    const wrangler =
      process.env.FORGE_WRANGLER ??
      here("../node_modules/wrangler/bin/wrangler.js");
    const ask = (...args) => {
      const run = spawnSync(
        process.execPath,
        [wrangler, ...args, "--config", path],
        {
          encoding: "utf8",
          env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
        },
      );
      try {
        if (run.status !== 0) throw new Error("failed");
        return JSON.parse(run.stdout.slice(run.stdout.indexOf("[")));
      } catch {
        bad(`wrangler ${args.slice(0, 2).join(" ")} failed or gave no list`);
        return [];
      }
    };
    const names = ask("secret", "list", "--format", "json").map((s) => s?.name);
    const required = SECRETS.filter((name) => {
      if (name === "CLERK_SECRET_KEY") return false;
      if (name === "GITHUB_APP_PRIVATE_KEY") return githubConfigured;
      if (name.startsWith("CLOUD_KMS_"))
        return vars.CLOUD_CUSTOMER_KEYS !== undefined;
      return (
        v3.names.length > 0 ||
        (name !== "V3_SEAL_KEY" && name !== "CLOUD_KEK_CURRENT")
      );
    });
    for (const name of required)
      if (!names.includes(name)) bad(`secret ${name} is not set on the Worker`);
    if (
      names.includes("CLERK_SECRET_KEY") !==
      (vars.CLERK_PUBLISHABLE_KEY !== undefined)
    )
      bad("CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY must be set together");
    if (!ask("kv", "namespace", "list").some((n) => n?.id === kv.id))
      bad("OAUTH_KV id is not an existing namespace");
  }
}
if (problems.length > 0) {
  console.error(
    `Preflight refused; nothing was deployed:\n- ${problems.join("\n- ")}`,
  );
  process.exit(1);
}
if (!githubConfigured)
  console.log(
    "Closing an issue with a pull request is off: no GitHub settings.",
  );
console.log(
  "Preflight passed. Deploy with: bun x wrangler deploy --config <your local config>",
);
