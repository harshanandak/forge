import type { BoardCaller } from "./routes.ts";

export const temporaryCan = { "*": ["read", "post"] } as const;
export const temporaryAllows: BoardCaller["allows"] = (permission) =>
  temporaryCan["*"].some((allowed) => permission === allowed);
