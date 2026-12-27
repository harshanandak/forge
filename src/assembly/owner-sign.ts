import { basename } from "node:path";
import { quoteDisplayText } from "../contract/display-text.ts";
import { digest, refuse } from "../core/trust/index.ts";
import {
  signHumanReceipt,
  verifyHumanReceipt,
  type HumanApproval,
} from "../core/trust/human-receipt.ts";
import type { StateClient } from "../ports/state.ts";
import { OwnerError, type ownerKeys } from "./owner-key.ts";

export async function signPending(options: {
  state: Pick<StateClient, "get" | "put">;
  request: string;
  deviceRoot: string;
  projectRoot: string;
  keys: ReturnType<typeof ownerKeys>;
  now?: () => number;
  prompt: (text: string, run: (pass: Buffer) => string) => Promise<string>;
}): Promise<string> {
  const {
    state,
    request: requestId,
    deviceRoot,
    projectRoot,
    keys,
    now = Date.now,
  } = options;
  let stored;
  try {
    stored = state.get(requestId);
  } catch {
    refuse("ACCOUNT_INTEGRITY", "Cannot read the pending approval.");
  }
  const row = stored?.value as
    | {
        id: string;
        ask: string;
        binding: string;
        signing?: Omit<HumanApproval, "requestId" | "digest">;
        expiresAt: number;
        status: string;
      }
    | undefined;
  const issuedAt = now();
  if (
    !stored ||
    row?.id !== requestId ||
    row.status !== "pending" ||
    !Number.isSafeInteger(row.expiresAt) ||
    row.expiresAt <= issuedAt
  )
    refuse("APPROVAL_REQUIRED", "No pending unexpired request with that ID.");
  const details = row.signing;
  if (
    !details ||
    typeof row.ask !== "string" ||
    details.projectId !== digest(projectRoot) ||
    details.deviceId !== digest(deviceRoot)
  )
    refuse(
      "APPROVAL_REQUIRED",
      "Request a fresh approval in this project before signing.",
    );
  const approval = {
    ...details,
    requestId,
    digest: row.binding,
    issuedAt,
    expiresAt: Math.min(row.expiresAt, issuedAt + 900000),
  };
  const display = JSON.stringify(approval, null, 2).replace(
    /[^\x20-\x7e\n]/g,
    (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
  );
  return options.prompt(
    `Request ${quoteDisplayText(row.ask)}\nProject ${quoteDisplayText(basename(projectRoot))}\n${display}\nSign only. This does not approve or run the operation.\nPassphrase`,
    (pass) => {
      return keys.withKey(pass, ({ privateKey, trusted, revoked }) => {
        if (now() >= approval.expiresAt)
          throw new OwnerError("The request or signing window expired.");
        if (state.get(requestId)?.revision !== stored.revision)
          throw new OwnerError("The pending request changed.");
        let receipt;
        try {
          receipt = signHumanReceipt(approval, privateKey);
        } catch {
          throw new OwnerError(
            "Invalid signing details. Request a new approval.",
          );
        }
        const checked = verifyHumanReceipt(
          receipt,
          approval,
          trusted,
          revoked,
          now(),
        );
        if (!checked.ok)
          throw new OwnerError("Owner receipt verification failed.");
        try {
          state.put(
            requestId,
            { ...row, receipt: checked.receipt },
            { expectRevision: stored.revision },
          );
        } catch {
          throw new OwnerError(
            "Cannot save receipt. Check whether the request changed.",
          );
        }
        return receipt.keyId;
      });
    },
  );
}
