import { expect, test } from "bun:test";
import {
  readMergePolicy,
  readMergePolicyPreimage,
  validateMergePolicies,
} from "../../cloud/src/merge-policy.ts";

function policyFor(project: string, repositoryId = 42) {
  return {
    project,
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
function mappedEnv() {
  return {
    FORGE_CLOUD_PROJECT: "alpha",
    FORGE_V3_PROJECTS: "alpha,beta",
    GITHUB_REPOSITORY_ID: "42",
    FORGE_MERGE_POLICIES: JSON.stringify({ alpha: policyFor("alpha") }),
  };
}
const unavailable = { ok: false, code: "UNAVAILABLE" } as const;

test("bootstrap policy is unchanged when FORGE_MERGE_POLICIES is unset", async () => {
  const env = {
    FORGE_CLOUD_PROJECT: "alpha",
    GITHUB_REPOSITORY_ID: "42",
    GITHUB_MERGE_POLICY: JSON.stringify(policyFor("alpha")),
  };
  expect(readMergePolicyPreimage(env).ok).toBe(true);
  expect(readMergePolicyPreimage(env, "alpha").ok).toBe(true);
  expect(readMergePolicyPreimage(env, "beta")).toMatchObject(unavailable);
  const read = await readMergePolicy(env, "alpha");
  expect(read.ok).toBe(true);
  if (read.ok) expect(read.policy.digest).toMatch(/^[a-f0-9]{64}$/);
}, 15_000);

test("the mapped policy for a project does not serve another project", async () => {
  const env = mappedEnv();
  expect(readMergePolicyPreimage(env, "alpha").ok).toBe(true);
  expect(readMergePolicyPreimage(env, "beta")).toMatchObject(unavailable);
  const read = await readMergePolicy(env, "alpha");
  expect(read.ok).toBe(true);
  if (read.ok) expect(read.policy.project).toBe("alpha");
  const borrowed = {
    ...env,
    FORGE_MERGE_POLICIES: JSON.stringify({
      alpha: policyFor("alpha"),
      beta: policyFor("alpha"),
    }),
  };
  expect(readMergePolicyPreimage(borrowed, "beta")).toMatchObject(unavailable);
  expect(validateMergePolicies(borrowed)).toBe(false);
}, 15_000);

test("an admitted project without a policy entry is unavailable", () => {
  expect(readMergePolicyPreimage(mappedEnv(), "beta")).toMatchObject(
    unavailable,
  );
  const emptied = { ...mappedEnv(), FORGE_MERGE_POLICIES: "{}" };
  expect(readMergePolicyPreimage(emptied, "alpha")).toMatchObject(unavailable);
}, 15_000);

test("mapped policies validate keys, project binding and repository", () => {
  const env = mappedEnv();
  expect(validateMergePolicies(env)).toBe(true);
  expect(
    validateMergePolicies({ ...env, FORGE_MERGE_POLICIES: "{invalid" }),
  ).toBe(false);
  expect(
    validateMergePolicies({
      ...env,
      FORGE_MERGE_POLICIES: JSON.stringify({ gamma: policyFor("gamma") }),
    }),
  ).toBe(false);
  expect(
    validateMergePolicies({
      ...env,
      FORGE_MERGE_POLICIES: JSON.stringify({
        alpha: policyFor("alpha"),
        beta: policyFor("beta", 43),
      }),
    }),
  ).toBe(true);
  expect(
    readMergePolicyPreimage(
      {
        ...env,
        FORGE_MERGE_POLICIES: JSON.stringify({
          alpha: policyFor("alpha"),
          beta: policyFor("beta", 43),
        }),
      },
      "beta",
    ).ok,
  ).toBe(true);
  expect(
    readMergePolicyPreimage(
      {
        ...env,
        FORGE_MERGE_POLICIES: JSON.stringify({
          alpha: policyFor("alpha", 43),
        }),
      },
      "alpha",
    ),
  ).toMatchObject(unavailable);
}, 15_000);
