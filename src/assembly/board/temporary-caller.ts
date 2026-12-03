import type { BoardCaller } from "./routes.ts";

export const temporaryBootstrapAllows: BoardCaller["allows"] = (permission) =>
  permission === "read" || permission === "post";
