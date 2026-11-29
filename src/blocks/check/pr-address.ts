const canonical =
  /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]*\/(?!\.{1,2}\/)[A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)(?![\s\S])/;
const oid = /^[a-f0-9]{40}(?![\s\S])/;
const projection =
  "{url:.html_url,number,baseRepo:.base.repo.full_name,headRepo:.head.repo.full_name,branch:.head.ref,head:.head.sha,state,merged,draft}";

export interface PullRequestAddress {
  readonly url: string;
  readonly repository: string;
  readonly number: number;
  readonly argv: string[];
}

export interface PullIdentity {
  readonly headRefOid: string;
  readonly branch: string;
  readonly state: "OPEN" | "CLOSED" | "MERGED";
  readonly draft: boolean;
}

export function pullRequestAddress(
  url: string,
): PullRequestAddress | undefined {
  const parsed = url.length <= 512 ? canonical.exec(url) : null;
  if (!parsed) return undefined;
  const repository = parsed[1]!;
  const number = Number(parsed[2]);
  if (!Number.isSafeInteger(number)) return undefined;
  return {
    url,
    repository,
    number,
    argv: [
      "api",
      `repos/${repository}/pulls/${number}`,
      "--hostname",
      "github.com",
      "--jq",
      projection,
    ],
  };
}

export function matchPullIdentity(
  address: PullRequestAddress,
  value: unknown,
  expected: { head?: string; branch?: string } = {},
): PullIdentity | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const {
    url,
    number,
    baseRepo,
    headRepo,
    head,
    branch,
    state,
    draft,
    merged,
  } = value as Record<string, unknown>;
  if (
    url !== address.url ||
    number !== address.number ||
    baseRepo !== address.repository ||
    headRepo !== address.repository ||
    typeof head !== "string" ||
    !oid.test(head) ||
    typeof branch !== "string" ||
    !branch ||
    /[\s\p{Cc}]/u.test(branch) ||
    (expected.head !== undefined && head !== expected.head.toLowerCase()) ||
    (expected.branch !== undefined && branch !== expected.branch) ||
    (state !== "open" && state !== "closed") ||
    typeof merged !== "boolean" ||
    (merged && state !== "closed") ||
    typeof draft !== "boolean"
  )
    return undefined;
  const phase = merged ? "MERGED" : state === "closed" ? "CLOSED" : "OPEN";
  return { headRefOid: head, branch, state: phase, draft };
}
