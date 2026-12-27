import type { OperationDeclaration } from "../../generated/types.ts";

/** Area-owned operation declarations; assembled output is generated, never committed. */
export const operations: Record<string, OperationDeclaration> = {
  "block.admit": {
    args: ["digest"],
    output: "trust/admit.output.schema.json",
    context: "device",
    idempotent: true,
    stability: "stable",
    effects: ["block:write"],
    input: "trust/admit.input.schema.json",
    callers: ["human"],
  },
  "block.revoke": {
    args: ["digest"],
    output: "trust/revoke.output.schema.json",
    context: "device",
    idempotent: true,
    stability: "stable",
    effects: ["block:write"],
    input: "trust/revoke.input.schema.json",
    callers: ["human"],
  },
  "block.enroll": {
    args: ["id"],
    output: "trust/enroll.output.schema.json",
    context: "device",
    idempotent: true,
    stability: "experimental",
    effects: ["block:write"],
    input: "trust/enroll.input.schema.json",
    callers: ["human"],
  },
  "block.withdraw": {
    args: ["id"],
    output: "trust/withdraw.output.schema.json",
    context: "device",
    idempotent: true,
    stability: "experimental",
    effects: ["block:write"],
    input: "trust/withdraw.input.schema.json",
    callers: ["human"],
  },
  "owner.policy": {
    output: "trust/policy.output.schema.json",
    context: "device",
    idempotent: true,
    stability: "stable",
    effects: ["block:write"],
    input: "trust/policy.input.schema.json",
    callers: ["human"],
  },
};
