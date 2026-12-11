import {
  createGithubAppCredential,
  type GithubAppBindings,
  type GithubCredentialPorts,
} from "./github-app-credential.ts";

import {
  mergePolicyBinding,
  parseRepositorySlug,
  readMergePolicy,
  readMergePolicyEntry,
  type MergePolicyBindings,
} from "./merge-policy.ts";

/** Ports reserved for server-owned evidence reads; construction performs no I/O. */
export function composeGithub(
  env: unknown,
  ports: GithubCredentialPorts = {
    fetch: (url, init) => fetch(url, init),
    now: () => Date.now(),
    deadline: (expire, ms) => {
      const timer = setTimeout(expire, ms);
      return () => clearTimeout(timer);
    },
  },
  project?: string,
) {
  const bindings =
    env && typeof env === "object"
      ? (env as GithubAppBindings & MergePolicyBindings)
      : {};
  const entry =
    project === undefined ? undefined : readMergePolicyEntry(bindings, project);
  const repository =
    project === undefined
      ? (parseRepositorySlug(bindings.GITHUB_REPOSITORY) ?? {
          host: "github.com" as const,
          owner: "",
          repo: "",
        })
      : entry?.ok && entry.repository !== undefined
        ? entry.repository
        : { host: "github.com" as const, owner: "", repo: "" };
  const credentialBindings =
    project === undefined
      ? bindings
      : entry?.ok
        ? {
            ...bindings,
            GITHUB_REPOSITORY_ID: String(entry.policy.repositoryId),
          }
        : { ...bindings, GITHUB_REPOSITORY_ID: undefined };
  return {
    ...ports,
    credential: createGithubAppCredential(credentialBindings, ports),
    mergePolicy: () => readMergePolicy(bindings, project),
    mergePolicyBinding: () => mergePolicyBinding(bindings, project),
    repository,
  };
}
