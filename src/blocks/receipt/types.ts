import type { CheckStatus } from "../check/types.ts";

export type { CheckReceipt, CheckStatus } from "../check/types.ts";

export const STATEMENT_TYPE: "https://in-toto.io/Statement/v1" =
  "https://in-toto.io/Statement/v1";

export const PREDICATE_TYPE: "https://forge.dev/receipt/v1" =
  "https://forge.dev/receipt/v1";

export type Classification = "public" | "team" | "internal" | "secret-denied";

export type RiskTier = 0 | 1 | 2;

export type SubjectDigestAlgorithm = "sha256" | "gitCommit" | "gitTree";

export interface SubjectDigest {
  readonly sha256?: string;
  readonly gitCommit?: string;
  readonly gitTree?: string;
}

export interface ReceiptSubject {
  readonly name: string;
  readonly digest: SubjectDigest;
}

export interface ReceiptCheck {
  readonly name: string;
  readonly status: CheckStatus;
}

export interface ReceiptPredicate {
  readonly verdict: CheckStatus;
  readonly checks: readonly ReceiptCheck[];
  readonly policyDigest?: string;
  readonly producerPins?: readonly string[];
  readonly actor?: string;
  readonly model?: string;
  readonly riskTier?: RiskTier;
  readonly classification: Classification;
  readonly issueId?: string;
  readonly verifiedAt: string;
  readonly receiptId: string;
  readonly reason: string;
  readonly inputsDigest: string;
}

export interface ReceiptStatement {
  readonly _type: typeof STATEMENT_TYPE;
  readonly subject: readonly ReceiptSubject[];
  readonly predicateType: typeof PREDICATE_TYPE;
  readonly predicate: ReceiptPredicate;
}

export interface ReceiptStatementContext {
  readonly policyDigest?: string;
  readonly producerPins?: readonly string[];
  readonly actor?: string;
  readonly model?: string;
  readonly riskTier?: RiskTier;
  readonly classification?: Classification;
  readonly issueId?: string;
  readonly verifiedAt?: string;
  readonly treeDigest?: string;
  readonly subjects?: readonly ReceiptSubject[];
}
