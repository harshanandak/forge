import { isObject } from "../../core/config/pointer.ts";

export interface CloudDeliveryPolicy {
  readonly repository: string;
  readonly repositoryId: number;
  readonly baseBranch: string;
}

export function isCloudDeliveryPolicy(
  value: unknown,
): value is CloudDeliveryPolicy {
  if (!isObject(value) || Object.keys(value).length !== 3) return false;
  const { repository, repositoryId, baseBranch } = value;
  return (
    typeof repository === "string" &&
    /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/.exec(repository)?.[0] ===
      repository &&
    typeof repositoryId === "number" &&
    Number.isSafeInteger(repositoryId) &&
    repositoryId > 0 &&
    typeof baseBranch === "string" &&
    baseBranch.length > 0 &&
    baseBranch.length <= 256 &&
    baseBranch.trim() === baseBranch &&
    !/[\p{Cc}]/u.test(baseBranch)
  );
}
