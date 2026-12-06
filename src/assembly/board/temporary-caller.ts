import type { BoardCaller } from "./routes.ts";

export const temporaryCan = {
  "*": ["read", "post", "react", "label"],
} as const;
export const temporaryAllows: BoardCaller["allows"] = (permission) =>
  temporaryCan["*"].some((allowed) => permission === allowed);
