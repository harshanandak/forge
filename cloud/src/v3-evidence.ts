import { ForgeFailure } from "../../src/contract/failure.ts";
import { SchemaRegistry } from "../../src/contract/schema.ts";
import { parseUntrustedJson } from "../../src/contract/untrusted.ts";
import { canonicalJson, digestValue } from "../../src/core/config/pointer.ts";
import receiptSchema from "../../src/blocks/work/schemas/receipt.output.json" with { type: "json" };
import { readGithubMergeEvidence } from "./github-evidence.ts";
import {
  evaluateMergeEvidence,
  type MergeCandidate,
  type MergePolicy,
} from "./merge-evidence.ts";
import type { mergePolicyBinding, readMergePolicy } from "./merge-policy.ts";
import { isPlainJson } from "./plain-json.ts";

export type Repository = Readonly<{
  host: "github.com";
  owner: string;
  repo: string;
}>;

export type DeliveryLink = Readonly<{
  key: string;
  revision: number;
  value?: unknown;
}>;

export type EvidenceInput = Readonly<{
  candidate: MergeCandidate;
  policy: MergePolicy;
  repository: Repository;
  verifierVersion: string;
  actor: string;
  device: string;
}>;

export interface EvidenceReceipt extends EvidenceInput {
  readonly format: "forge.cloud-evidence-receipt/1";
  readonly id: string;
  readonly origin: "verified" | "imported";
  readonly subjectKind: "merge-commit";
}

type PolicyResult = Awaited<ReturnType<typeof readMergePolicy>>;

export type MergeProof = Readonly<{
  policy: MergePolicy;
  binding: ReturnType<typeof mergePolicyBinding>;
  candidate: MergeCandidate;
}>;

export type ReceiptProof = MergeProof & Readonly<{ repository: Repository }>;

export type EvidencePorts = Parameters<typeof readGithubMergeEvidence>[1] &
  Readonly<{
    mergePolicy: () => Promise<PolicyResult>;
    mergePolicyBinding: () => ReturnType<typeof mergePolicyBinding>;
  }>;

export const MAX_EVIDENCE_BYTES = 16 * 1024;
const registry = new SchemaRegistry([receiptSchema]);
const fail = (code = "RECEIPT_INVALID", message = code): ForgeFailure =>
  new ForgeFailure({ code, message, retry: "never" });

export function deliveryMatches(
  link: DeliveryLink | undefined,
  repository: Repository,
  pr: number,
): link is DeliveryLink {
  const expectedUrl = `https://${repository.host}/${repository.owner}/${repository.repo}/pull/${pr}`;
  const url = (link?.value as { url?: unknown } | undefined)?.url;
  return (
    link !== undefined &&
    typeof url === "string" &&
    url.toLowerCase() === expectedUrl.toLowerCase()
  );
}

export async function prepareMergeProof(input: {
  readonly id: string;
  readonly pr: number;
  readonly link: DeliveryLink;
  readonly repository: Repository;
  readonly ports: EvidencePorts;
}): Promise<MergeProof> {
  const { id, pr, link, repository, ports } = input;
  const binding = ports.mergePolicyBinding();
  const p0 = await ports.mergePolicy();
  if (!p0.ok) throw fail(p0.code, p0.reason);
  if (!repository.owner || !repository.repo)
    throw fail("UNAVAILABLE", "Server merge policy is missing or invalid");
  const policy = p0.policy;
  const observed = await readGithubMergeEvidence(
    {
      locator: {
        owner: repository.owner,
        repo: repository.repo,
        repositoryId: policy.repositoryId,
        branch: policy.baseBranch,
        prNumber: pr,
      },
      policy,
      binding: {
        project: policy.project,
        issueId: id,
        linkKey: link.key,
        linkRevision: link.revision,
        repositoryId: policy.repositoryId,
        prNumber: pr,
      },
    },
    ports,
  );
  if (!observed.ok)
    throw new ForgeFailure(
      { code: observed.code, message: observed.reason, retry: "never" },
      observed.code === "INPUT_CONFLICT" &&
        observed.reason.endsWith("(it is open)")
        ? "receipt.pr_open"
        : observed.code === "INPUT_CONFLICT" &&
            observed.reason.endsWith("(it was closed without merging)")
          ? "receipt.pr_closed_unmerged"
          : undefined,
    );
  const evaluated = evaluateMergeEvidence(
    policy,
    observed.value.binding,
    observed.value,
    new Date(ports.now()).toISOString(),
  );
  if (!evaluated.eligible) throw fail(evaluated.code, evaluated.reason);
  return { policy, binding, candidate: evaluated.candidate };
}

export function assertProofCurrent(
  proof: MergeProof,
  link: DeliveryLink | undefined,
  p1: PolicyResult,
  bindingNow: ReturnType<typeof mergePolicyBinding>,
): void {
  if (
    !link ||
    link.key !== proof.candidate.binding.linkKey ||
    link.revision !== proof.candidate.binding.linkRevision
  )
    throw fail(
      "INPUT_CONFLICT",
      "Delivery changed during evidence verification",
    );
  if (!p1.ok) throw fail(p1.code, p1.reason);
  if (
    p1.policy.digest !== proof.policy.digest ||
    bindingNow.some((value, index) => value !== proof.binding[index])
  )
    throw fail(
      "INPUT_CONFLICT",
      "Merge policy changed during evidence verification",
    );
}

export function decodeEvidence(text: string): EvidenceReceipt {
  const parsed = parseUntrustedJson(text, {
    maxBytes: MAX_EVIDENCE_BYTES,
    maxDepth: 16,
    maxNodes: 4096,
    maxStringLength: 256,
  });
  if (
    !parsed.ok ||
    !isPlainJson(parsed.value) ||
    registry.validate("#", parsed.value).length
  )
    throw fail();
  const receipt = parsed.value as EvidenceReceipt;
  const c = receipt.candidate;
  const result = evaluateMergeEvidence(
    receipt.policy,
    c.binding,
    {
      binding: c.binding,
      initialPr: c.finalPr,
      finalPr: c.finalPr,
      targetTip: c.targetTip,
      ancestry: c.ancestry,
      completeness: "complete",
      runs: c.runs,
    },
    c.verifiedAt,
  );
  if (!result.eligible || canonicalJson(result.candidate) !== canonicalJson(c))
    throw fail();
  return receipt;
}

export const evidenceEligible = (receipt: EvidenceReceipt): boolean =>
  receipt.origin === "verified";

export const evidenceReceiptId = (
  prefix: string,
  issueId: string,
  outcomeId: string,
): string => {
  const hex = digestValue([
    "forge/v3/receipt/1",
    prefix,
    issueId,
    outcomeId,
  ]).slice(7, 39);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

export function buildEvidenceReceipt(
  proof: ReceiptProof,
  actor: string,
  device: string,
  verifierVersion: string,
  id: string = crypto.randomUUID(),
): EvidenceReceipt {
  return decodeEvidence(
    JSON.stringify({
      format: "forge.cloud-evidence-receipt/1",
      id,
      origin: "verified",
      subjectKind: "merge-commit",
      candidate: proof.candidate,
      policy: proof.policy,
      repository: proof.repository,
      verifierVersion,
      actor,
      device,
    }),
  );
}
