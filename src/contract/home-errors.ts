import type { ForgeError } from "../generated/types.ts";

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
