import { createHash } from "node:crypto";
import type { HashSecret } from "../contract/runtime.ts";

export const hashSecret: HashSecret = (secret) =>
  createHash("sha256").update(secret).digest("hex");
