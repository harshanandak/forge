import type { ForgeError } from "../generated/types.ts";

/** Thrown by a service client inside a handler; the runtime turns it into a failure envelope. */
export class ForgeFailure extends Error {
  readonly error: ForgeError;
  declare readonly reasonId?: string;

  constructor(error: ForgeError, reasonId?: string) {
    super(`${error.code}: ${error.message}`);
    this.name = "ForgeFailure";
    this.error = error;
    if (reasonId !== undefined) this.reasonId = reasonId;
  }
}

export const homeUnreachable: ForgeError = {
  code: "UNAVAILABLE",
  message: "The Home is unreachable.",
  retry: "safe",
  repair: "Run forge remote status to check the saved connection.",
};

export const liveClaimUnavailable: ForgeError = {
  ...homeUnreachable,
  message:
    homeUnreachable.message +
    " This action needs a live claim. Nothing was changed at the Home.",
};

export const foregroundRequired: ForgeError = {
  code: "UNAVAILABLE",
  message: "This operation requires a direct foreground Forge CLI invocation.",
  retry: "never",
};
