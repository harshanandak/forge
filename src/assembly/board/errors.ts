export interface BoardErrorEnvelope {
  readonly error: { readonly code: string; readonly message: string };
}

type BoardErrorResponse = { status: number; body: BoardErrorEnvelope };

export function boardError(
  status: number,
  code: string,
  message: string,
): BoardErrorResponse {
  return { status, body: { error: { code, message } } };
}

export const authorityRequired: BoardErrorResponse = boardError(
  403,
  "forge_authority_required",
  "Forge keeps this decision. It needs an owner approval or a verified receipt, which a Board request cannot carry. Use forge-next.",
);
