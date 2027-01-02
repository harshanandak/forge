import { createHash } from "node:crypto";
import { quoteExampleArgument } from "../../contract/example.ts";
import { ForgeFailure } from "../../contract/failure.ts";
import { validateSecretRef } from "../../generated/validators.ts";
import type { Caller, ForgeError, SecretRef } from "../../generated/types.ts";

export function refuse(
  code: string,
  message: string,
  details?: Partial<
    Pick<ForgeError, "observed" | "repair" | "retry" | "expected">
  >,
): never {
  throw new ForgeFailure({ code, message, retry: "never", ...details });
}

export function digest(value: string | Uint8Array): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

export const TRUST_NAMESPACE = "forge/core-trust";

export interface TrustRecord {
  readonly admitted: boolean;
  readonly readScopes?: readonly string[];
  readonly effects: readonly string[];
}

/** The embedding binds persistence to its state owner; reads never create storage. */
export interface TrustRecords {
  get(
    digest: string,
  ): (TrustRecord & { readonly revision?: number }) | undefined;
  set(digest: string, record: TrustRecord, expectRevision: number): void;
  delete(digest: string, expectRevision: number): void;
}

declare const ownerApproval: unique symbol;
export interface OwnerApproval {
  readonly [ownerApproval]: true;
}
export type ApprovalValidator = (
  approval: OwnerApproval,
  op: string,
  input: unknown,
) => boolean;
export type GrantRepair = (
  digest: string,
  effects: readonly string[],
) => string;

const defaultGrantRepair: GrantRepair = (capturedDigest, missing) => {
  const prefix = `forge config grant --digest ${capturedDigest} --effects`;
  const json = JSON.stringify(missing);
  const bash = quoteExampleArgument(json, "POSIX", false);
  const legacy = quoteExampleArgument(json, "PowerShell 5.1", false);
  return `Bash or PowerShell 7.3+: ${prefix} ${bash}\nWindows PowerShell 5.1 or PowerShell 7.0-7.2: ${prefix} ${legacy}`;
};

/** The embedding owns approval evidence; block services never receive this store. */
export class TrustStore {
  readonly #records: TrustRecords;
  readonly #approve: ApprovalValidator;
  readonly #grantRepair: GrantRepair;

  constructor(
    records: TrustRecords = new Map<string, TrustRecord>(),
    approve: ApprovalValidator = () => false,
    grantRepair: GrantRepair = defaultGrantRepair,
  ) {
    this.#records = records;
    this.#approve = approve;
    this.#grantRepair = grantRepair;
  }

  admit(
    approval: OwnerApproval,
    capturedDigest: string,
    effects?: readonly string[],
    readScope?: string,
  ): void {
    const input =
      effects === undefined
        ? { digest: capturedDigest }
        : { digest: capturedDigest, grantEffects: true, effects };
    if (!this.#approve(approval, "block.admit", input))
      refuse("APPROVAL_REQUIRED", "Admission requires an owner approval proof");
    const previous = this.#records.get(capturedDigest);
    const nextEffects =
      effects === undefined
        ? (previous?.effects ?? [])
        : [...new Set([...(previous?.effects ?? []), ...effects])];
    const readScopes =
      readScope && effects?.includes("files:read")
        ? [...new Set([...(previous?.readScopes ?? []), readScope])]
        : previous?.readScopes;
    this.#records.set(
      capturedDigest,
      {
        admitted: true,
        effects: nextEffects,
        ...(readScopes && { readScopes }),
      },
      previous?.revision ?? 0,
    );
  }

  revoke(caller: Caller, capturedDigest: string): void {
    if (caller !== "human")
      refuse("GRANT_REQUIRED", "only a human may revoke trust");
    const record = this.#records.get(capturedDigest);
    if (record) this.#records.delete(capturedDigest, record.revision ?? 0);
  }

  withdraw(
    approval: OwnerApproval,
    digest: string,
    effects?: readonly string[],
  ): boolean {
    const input = effects === undefined ? { digest } : { digest, effects };
    if (!this.#approve(approval, "block.revoke", input))
      refuse(
        "APPROVAL_REQUIRED",
        "Withdrawal requires an owner approval proof",
      );
    const record = this.#records.get(digest);
    if (!record) return false;
    if (effects === undefined) {
      this.#records.delete(digest, record.revision ?? 0);
      return true;
    }
    const remaining = record.effects.filter(
      (effect) => !effects.includes(effect),
    );
    if (remaining.length === record.effects.length) return false;
    this.#records.set(
      digest,
      {
        admitted: record.admitted,
        effects: remaining,
        ...(remaining.includes("files:read") &&
          record.readScopes && { readScopes: record.readScopes }),
      },
      record.revision ?? 0,
    );
    return true;
  }

  grant(
    approval: OwnerApproval,
    capturedDigest: string,
    effects: readonly string[],
    readScope?: string,
  ): void {
    if (
      !this.#approve(approval, "config.grant", {
        digest: capturedDigest,
        effects,
      })
    )
      refuse("APPROVAL_REQUIRED", "Grant requires an owner approval proof");
    const previous = this.#records.get(capturedDigest);
    this.#records.set(
      capturedDigest,
      {
        admitted: previous?.admitted ?? false,
        ...(readScope && effects.includes("files:read")
          ? {
              readScopes: [
                ...new Set([...(previous?.readScopes ?? []), readScope]),
              ],
            }
          : previous?.readScopes && { readScopes: previous.readScopes }),
        effects: [...new Set([...(previous?.effects ?? []), ...effects])],
      },
      previous?.revision ?? 0,
    );
  }

  check(capturedDigest: string, effects: readonly string[]): void {
    const record = this.#records.get(capturedDigest);
    if (record?.admitted !== true)
      refuse("ADMISSION_REQUIRED", "captured bytes need human admission", {
        repair: `forge block admit ${capturedDigest}`,
      });
    if (effects.some((effect) => !record.effects.includes(effect))) {
      const missing = effects.filter(
        (effect) => !record.effects.includes(effect),
      );
      refuse(
        "GRANT_REQUIRED",
        "declared effects need human grants for these captured bytes",
        {
          repair: this.#grantRepair(capturedDigest, missing),
        },
      );
    }
  }
}

/** Resolve only a validated reference; plaintext is never accepted at this boundary. */
export function secretReference(value: unknown): SecretRef {
  const checked = validateSecretRef(value);
  if (!checked.ok) refuse("INPUT_INVALID", "expected a SecretRef");
  return Object.freeze({ ...checked.value });
}
