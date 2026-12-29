import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../..");
const STUB = `import { appendFileSync } from "node:fs";
const a = process.argv.slice(2);
appendFileSync(process.env.STUB_LOG, a[0] + " " + a[1] + "\\n");
if (a[0] === "secret") console.log(JSON.stringify(process.env.STUB_SECRETS.split(",").filter(Boolean).map((name) => ({ name }))));
else if (a[0] === "kv") console.log(JSON.stringify([{ id: "fedcba9876543210fedcba9876543210" }]));
else process.exit(1);
`;

function configText(vars: Record<string, string | undefined>): string {
  let text = readFileSync(join(ROOT, "cloud/wrangler.example.jsonc"), "utf8");
  const replacements: readonly (readonly [string, string])[] = [
    ["<account-id>", "0123456789abcdef0123456789abcdef"],
    ["<kv-namespace-id>", "fedcba9876543210fedcba9876543210"],
    ["<worker-name>", "forge-cloud-ci"],
    ["<clerk-frontend-api-url>", "https://clerk.ci.test"],
    ["<clerk-client-id>", "ci-client"],
    ["<worker-origin>", "https://forge-cloud-ci.ci.test"],
    ["<owner-subject>", "user_CI1"],
    ["<project-name>", "ci-project"],
    ["<id-prefix>", "ci"],
    ["<github-app-id>", "12345"],
    ["<github-installation-id>", "67890"],
    ["<admitted-repository-id>", "42"],
    ["<owner>/<repo>", "acme/ci-project"],
    ["<base-branch>", "main"],
    ["<policy-version>", "1"],
    ["<producer-app-id>", "15368"],
    ["<workflow-id>", "99"],
    ["<workflow-file>", "ci"],
    ["<workflow-sha256>", "a".repeat(64)],
    ["<required-check-name>", "CI Gate"],
  ];
  for (const [from, to] of replacements) text = text.replaceAll(from, to);
  for (const [name, value] of Object.entries(vars)) {
    const line = new RegExp(`^ *"${name}": .*\\r?\\n`, "m");
    text = text.replace(line, "");
    if (value !== undefined)
      text = text.replace(
        /"vars": \{\r?\n/,
        (match) => `${match}    "${name}": "${value}",\n`,
      );
  }
  return text;
}

function runPreflight(
  vars: Record<string, string | undefined>,
  secrets: string,
): { status: number; output: string; calls: string } {
  const dir = mkdtempSync(join(tmpdir(), "forge-preflight-"));
  try {
    const config = join(dir, "wrangler.test.jsonc");
    const stub = join(dir, "stub.mjs");
    const log = join(dir, "stub.log");
    writeFileSync(config, configText(vars));
    writeFileSync(stub, STUB);
    writeFileSync(log, "");
    const run = spawnSync(
      process.execPath,
      [join(ROOT, "cloud/scripts/preflight.mjs"), "--config", config],
      {
        encoding: "utf8",
        cwd: join(ROOT, "cloud"),
        env: {
          ...process.env,
          FORGE_WRANGLER: stub,
          STUB_LOG: log,
          STUB_SECRETS: secrets,
          WRANGLER_SEND_METRICS: "false",
        },
      },
    );
    return {
      status: run.status ?? 1,
      output: `${run.stdout ?? ""}${run.stderr ?? ""}`,
      calls: readFileSync(log, "utf8"),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const VALID_KEY = `pk_test_${btoa("clerk.ci.test$").replaceAll("=", "")}`;
const CORE_SECRETS = "DEVICE_LOGIN_HMAC_KEY,ADMIN_TOKEN";
const BASE_SECRETS = `${CORE_SECRETS},GITHUB_APP_PRIVATE_KEY`;
const SINGLE_PROJECT_GITHUB_VARS = [
  "GITHUB_APP_ID",
  "GITHUB_APP_INSTALLATION_ID",
  "GITHUB_REPOSITORY_ID",
  "GITHUB_REPOSITORY",
  "GITHUB_MERGE_POLICY",
] as const;
const NO_GITHUB_VARS: Record<string, undefined> = Object.fromEntries(
  SINGLE_PROJECT_GITHUB_VARS.map((name) => [name, undefined]),
);

test("preflight refuses a publishable key without the secret", () => {
  const run = runPreflight({ CLERK_PUBLISHABLE_KEY: VALID_KEY }, BASE_SECRETS);
  expect(run.status).not.toBe(0);
  expect(run.output).toContain(
    "CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY must be set together",
  );
}, 30_000);

test("preflight refuses the secret without a publishable key", () => {
  const run = runPreflight({}, `${BASE_SECRETS},CLERK_SECRET_KEY`);
  expect(run.status).not.toBe(0);
  expect(run.output).toContain(
    "CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY must be set together",
  );
}, 30_000);

test("preflight passes with both keys set", () => {
  const run = runPreflight(
    { CLERK_PUBLISHABLE_KEY: VALID_KEY },
    `${BASE_SECRETS},CLERK_SECRET_KEY`,
  );
  expect(run.output).not.toContain("Refused");
  expect(run.status).toBe(0);
}, 30_000);

test("preflight refuses a malformed publishable key locally", () => {
  const run = runPreflight(
    { CLERK_PUBLISHABLE_KEY: "pk_test_garbage" },
    `${BASE_SECRETS},CLERK_SECRET_KEY`,
  );
  expect(run.status).not.toBe(0);
  expect(run.output).toContain(
    "var CLERK_PUBLISHABLE_KEY is missing, a placeholder or invalid",
  );
  expect(run.calls).toBe("");
}, 30_000);

test("preflight passes with an absolute https poppy browser session endpoint", () => {
  const run = runPreflight(
    {
      POPPY_BROWSER_SESSION_ENDPOINT:
        "https://clerk.ci.test/v1/poppy/browser_sessions",
    },
    BASE_SECRETS,
  );
  expect(run.output).not.toContain("Refused");
  expect(run.status).toBe(0);
}, 30_000);

test("preflight refuses a non-https poppy browser session endpoint locally", () => {
  for (const value of [
    "http://clerk.ci.test/v1/poppy/browser_sessions",
    "https:clerk.ci.test/v1/poppy/browser_sessions",
    "https:/clerk.ci.test/v1/poppy/browser_sessions",
    "https://clerk.ci.test/v1/poppy/browser_sessions?",
    "https://clerk.ci.test/v1/poppy/browser_sessions#",
    "https://clerk.ci.test",
    "not-a-url",
    "/v1/poppy/browser_sessions",
    "",
  ]) {
    const run = runPreflight(
      { POPPY_BROWSER_SESSION_ENDPOINT: value },
      BASE_SECRETS,
    );
    expect(run.status).not.toBe(0);
    expect(run.output).toContain(
      "var POPPY_BROWSER_SESSION_ENDPOINT is missing, a placeholder or invalid",
    );
    expect(run.calls).toBe("");
  }
}, 30_000);

test("preflight refuses an unadmitted project or invalid prefix in the id prefix list", () => {
  const good = runPreflight(
    { FORGE_CLOUD_ID_PREFIXES: "ci-project=side" },
    BASE_SECRETS,
  );
  expect(good.output).not.toContain("Refused");
  expect(good.status).toBe(0);
  for (const bad of ["unknown=side", "ci-project=Not Valid", "ci-project"]) {
    const run = runPreflight({ FORGE_CLOUD_ID_PREFIXES: bad }, BASE_SECRETS);
    expect(run.status).not.toBe(0);
    expect(run.output).toContain("var FORGE_CLOUD_ID_PREFIXES is");
    expect(run.calls).toBe("");
  }
}, 30_000);

function mergePolicyFor(
  project: string,
  repositoryId = 42,
  repository?: string,
) {
  return {
    project,
    ...(repository === undefined ? {} : { repository }),
    repositoryId,
    baseBranch: "main",
    version: "1",
    producer: {
      repositoryId,
      appId: 7,
      workflowId: 9,
      workflowPath: ".github/workflows/ci.yml",
      workflowDigest: "a".repeat(64),
    },
    requiredChecks: ["ci"],
  };
}
const escapeVar = (raw: string) =>
  raw.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
const policiesVar = (value: unknown) => escapeVar(JSON.stringify(value));

test("preflight passes with per-project merge policies for admitted projects", () => {
  const run = runPreflight(
    {
      FORGE_V3_PROJECTS: "ci-project,other-project",
      FORGE_MERGE_POLICIES: policiesVar({
        "ci-project": mergePolicyFor("ci-project", 42, "acme/ci-project"),
        "other-project": mergePolicyFor(
          "other-project",
          43,
          "acme/other-project",
        ),
      }),
    },
    `${BASE_SECRETS},V3_SEAL_KEY,CLOUD_KEK_CURRENT`,
  );
  expect(run.output).not.toContain("Refused");
  expect(run.status).toBe(0);
}, 30_000);

test("preflight refuses malformed or unadmitted merge policies locally", () => {
  const ci = mergePolicyFor("ci-project", 42, "acme/ci-project");
  const other = mergePolicyFor("other-project", 43, "acme/other-project");
  for (const [label, vars] of [
    ["invalid json", { FORGE_MERGE_POLICIES: "{invalid" }],
    [
      "unadmitted key",
      {
        FORGE_MERGE_POLICIES: policiesVar({
          gamma: mergePolicyFor("gamma", 44, "acme/gamma"),
        }),
      },
    ],
    [
      "project mismatch",
      {
        FORGE_MERGE_POLICIES: policiesVar({
          "ci-project": mergePolicyFor("other-project", 42, "acme/ci-project"),
          "other-project": other,
        }),
      },
    ],
    [
      "repositoryId mismatch",
      {
        FORGE_MERGE_POLICIES: policiesVar({
          "ci-project": mergePolicyFor("ci-project", 43, "acme/ci-project"),
          "other-project": other,
        }),
      },
    ],
    [
      "omits admitted project",
      { FORGE_MERGE_POLICIES: policiesVar({ "ci-project": ci }) },
    ],
    [
      "non-bootstrap missing slug",
      {
        FORGE_MERGE_POLICIES: policiesVar({
          "ci-project": ci,
          "other-project": mergePolicyFor("other-project", 43),
        }),
      },
    ],
    [
      "non-bootstrap traversal slug",
      {
        FORGE_MERGE_POLICIES: policiesVar({
          "ci-project": ci,
          "other-project": mergePolicyFor("other-project", 43, "../x"),
        }),
      },
    ],
    [
      "bootstrap slug mismatch",
      {
        GITHUB_REPOSITORY: "acme/wrong",
        FORGE_MERGE_POLICIES: policiesVar({
          "ci-project": ci,
          "other-project": other,
        }),
      },
    ],
    [
      "bootstrap placeholder slug",
      {
        GITHUB_REPOSITORY: "<owner>/<repo>",
        FORGE_MERGE_POLICIES: policiesVar({
          "ci-project": ci,
          "other-project": other,
        }),
      },
    ],
    [
      "case-colliding key",
      {
        FORGE_MERGE_POLICIES: policiesVar({
          "ci-project": ci,
          "Ci-project": mergePolicyFor("Ci-project", 42, "acme/ci-project"),
          "other-project": other,
        }),
      },
    ],
    [
      "duplicate key",
      {
        FORGE_MERGE_POLICIES: escapeVar(
          `{"ci-project":${JSON.stringify(ci)},"ci-project":${JSON.stringify(ci)},"other-project":${JSON.stringify(other)}}`,
        ),
      },
    ],
    [
      "escaped duplicate key",
      {
        FORGE_MERGE_POLICIES: escapeVar(
          `{"\\u0063i-project":${JSON.stringify(ci)},"ci-project":${JSON.stringify(ci)},"other-project":${JSON.stringify(other)}}`,
        ),
      },
    ],
    [
      "traversal key",
      {
        FORGE_MERGE_POLICIES: policiesVar({
          "ci-project": ci,
          "other-project": other,
          "../x": other,
        }),
      },
    ],
    [
      "malformed key with space",
      {
        FORGE_MERGE_POLICIES: policiesVar({
          "ci-project": ci,
          "other-project": other,
          "a b": other,
        }),
      },
    ],
  ] as const) {
    const run = runPreflight(
      {
        FORGE_V3_PROJECTS: "ci-project,other-project",
        ...vars,
      },
      BASE_SECRETS,
    );
    expect(run.status, label).not.toBe(0);
    expect(run.output, label).toContain("var FORGE_MERGE_POLICIES is invalid");
    expect(run.calls, label).toBe("");
  }
}, 30_000);

test("preflight refuses the secret key as a plaintext var", () => {
  const run = runPreflight(
    { CLERK_SECRET_KEY: "sk_test_whatever" },
    `${BASE_SECRETS},CLERK_SECRET_KEY`,
  );
  expect(run.status).not.toBe(0);
  expect(run.output).toContain(
    "CLERK_SECRET_KEY is a secret and must not be a var",
  );
  expect(run.calls).toBe("");
}, 30_000);

test("preflight refuses a missing data key secret and passes when it is present", () => {
  const vars = { FORGE_V3_PROJECTS: "ci-project" };
  const missing = runPreflight(vars, `${BASE_SECRETS},V3_SEAL_KEY`);
  expect(missing.status).not.toBe(0);
  expect(missing.output).toContain(
    "secret CLOUD_KEK_CURRENT is not set on the Worker",
  );
  expect(missing.output).not.toContain("secret V3_SEAL_KEY is not set");
  const present = runPreflight(
    vars,
    `${BASE_SECRETS},V3_SEAL_KEY,CLOUD_KEK_CURRENT`,
  );
  expect(present.output).not.toContain("Refused");
  expect(present.status).toBe(0);
}, 30_000);

test("preflight adds no data key requirement without a v3 selector", () => {
  const run = runPreflight({}, BASE_SECRETS);
  expect(run.output).not.toContain("Refused");
  expect(run.status).toBe(0);
}, 30_000);

test("preflight passes with no GitHub settings and notes pull-request close is off", () => {
  const run = runPreflight(NO_GITHUB_VARS, CORE_SECRETS);
  expect(run.status).toBe(0);
  expect(run.output).not.toContain("Refused");
  expect(run.output).toContain(
    "Closing an issue with a pull request is off: no GitHub settings.",
  );
}, 30_000);

test("preflight passes with all single-project GitHub settings valid and private key set", () => {
  const run = runPreflight({}, BASE_SECRETS);
  expect(run.status).toBe(0);
  expect(run.output).not.toContain("Refused");
  expect(run.output).not.toContain(
    "Closing an issue with a pull request is off: no GitHub settings.",
  );
}, 30_000);

test("preflight refuses each single-project GitHub var missing in turn locally", () => {
  for (const name of SINGLE_PROJECT_GITHUB_VARS) {
    const run = runPreflight({ [name]: undefined }, BASE_SECRETS);
    expect(run.status, name).not.toBe(0);
    expect(run.output, name).toContain(
      `var ${name} is missing, a placeholder or invalid`,
    );
    for (const other of SINGLE_PROJECT_GITHUB_VARS)
      if (other !== name)
        expect(run.output, `${name} must not blame ${other}`).not.toContain(
          `var ${other} is missing, a placeholder or invalid`,
        );
    expect(run.calls, name).toBe("");
  }
}, 30_000);

test("preflight refuses placeholder GitHub vars locally without printing values", () => {
  const cases: readonly (readonly [string, string, string])[] = [
    ["GITHUB_APP_ID", "<github-app-id>", "<github-app-id>"],
    [
      "GITHUB_APP_INSTALLATION_ID",
      "placeholder-install",
      "placeholder-install",
    ],
    [
      "GITHUB_REPOSITORY_ID",
      "<admitted-repository-id>",
      "<admitted-repository-id>",
    ],
    ["GITHUB_REPOSITORY", "<owner>/<repo>", "<owner>/<repo>"],
    ["GITHUB_REPOSITORY", "example/ci-project", "example/ci-project"],
    [
      "GITHUB_MERGE_POLICY",
      policiesVar({
        ...mergePolicyFor("ci-project", 42),
        baseBranch: "<base-branch>",
      }),
      "<base-branch>",
    ],
  ];
  for (const [name, value, marker] of cases) {
    const run = runPreflight({ [name]: value }, BASE_SECRETS);
    expect(run.status, `${name}=${marker}`).not.toBe(0);
    expect(run.output, `${name}=${marker}`).toContain(
      `var ${name} is missing, a placeholder or invalid`,
    );
    expect(run.output, `${name}=${marker}`).not.toContain(marker);
    expect(run.calls, `${name}=${marker}`).toBe("");
  }
}, 30_000);

test("preflight refuses single-project GitHub repository ids that disagree locally", () => {
  const wrongEnvId = runPreflight({ GITHUB_REPOSITORY_ID: "99" }, BASE_SECRETS);
  expect(wrongEnvId.status).not.toBe(0);
  expect(wrongEnvId.output).toContain(
    "var GITHUB_MERGE_POLICY is missing, a placeholder or invalid",
  );
  expect(wrongEnvId.calls).toBe("");

  const wrongProducerId = runPreflight(
    {
      GITHUB_MERGE_POLICY: policiesVar({
        ...mergePolicyFor("ci-project", 42),
        producer: {
          ...mergePolicyFor("ci-project", 42).producer,
          repositoryId: 99,
        },
      }),
    },
    BASE_SECRETS,
  );
  expect(wrongProducerId.status).not.toBe(0);
  expect(wrongProducerId.output).toContain(
    "var GITHUB_MERGE_POLICY is missing, a placeholder or invalid",
  );
  expect(wrongProducerId.calls).toBe("");
}, 30_000);

test("preflight checks only required GitHub app vars and private key when FORGE_MERGE_POLICIES is set", () => {
  const mapVars = {
    FORGE_V3_PROJECTS: "ci-project,other-project",
    FORGE_MERGE_POLICIES: policiesVar({
      "ci-project": mergePolicyFor("ci-project", 42, "acme/ci-project"),
      "other-project": mergePolicyFor(
        "other-project",
        43,
        "acme/other-project",
      ),
    }),
    GITHUB_REPOSITORY_ID: undefined,
    GITHUB_REPOSITORY: undefined,
    GITHUB_MERGE_POLICY: undefined,
  };
  const v3Secrets = `${BASE_SECRETS},V3_SEAL_KEY,CLOUD_KEK_CURRENT`;
  const ok = runPreflight(mapVars, v3Secrets);
  expect(ok.status).toBe(0);
  expect(ok.output).not.toContain("Refused");
  expect(ok.output).not.toContain(
    "Closing an issue with a pull request is off: no GitHub settings.",
  );

  for (const name of ["GITHUB_APP_ID", "GITHUB_APP_INSTALLATION_ID"] as const) {
    const missing = runPreflight({ ...mapVars, [name]: undefined }, v3Secrets);
    expect(missing.status, name).not.toBe(0);
    expect(missing.output, name).toContain(
      `var ${name} is missing, a placeholder or invalid`,
    );
    expect(missing.calls, name).toBe("");
  }

  const missingKey = runPreflight(
    mapVars,
    `${CORE_SECRETS},V3_SEAL_KEY,CLOUD_KEK_CURRENT`,
  );
  expect(missingKey.status).not.toBe(0);
  expect(missingKey.output).toContain(
    "secret GITHUB_APP_PRIVATE_KEY is not set on the Worker",
  );
}, 30_000);

test("preflight requires GITHUB_APP_PRIVATE_KEY as a Worker secret when GitHub closing is configured", () => {
  const missing = runPreflight({}, CORE_SECRETS);
  expect(missing.status).not.toBe(0);
  expect(missing.output).toContain(
    "secret GITHUB_APP_PRIVATE_KEY is not set on the Worker",
  );

  const plaintext = runPreflight(
    { GITHUB_APP_PRIVATE_KEY: "not-a-var" },
    BASE_SECRETS,
  );
  expect(plaintext.status).not.toBe(0);
  expect(plaintext.output).toContain(
    "GITHUB_APP_PRIVATE_KEY is a secret and must not be a var",
  );
  expect(plaintext.calls).toBe("");
}, 30_000);
