import { boardHttpError as error } from "../../ports/board-http.ts";
import type { BoardHttpResponse as Reply } from "../../ports/board-http.ts";

export const unauthorized: Reply = error(
  401,
  "unauthorized",
  "Token required.",
);
export const notFound: Reply = error(404, "not_found", "Unknown route.");
export const deferred: Reply = error(501, "not_implemented", "Deferred route.");
export const authorityRequired: Reply = error(
  403,
  "forge_authority_required",
  "Use Forge for approvals and merge receipts.",
);
