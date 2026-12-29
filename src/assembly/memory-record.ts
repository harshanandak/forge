import { existsSync } from "node:fs";
import { writePrivateTextAtomic } from "../adapters/fs/durable-io.ts";

export function publishMemoryRecord(file: string, contents: string): void {
  try {
    writePrivateTextAtomic(file, contents, undefined, "exclusive");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !existsSync(file))
      throw error;
  }
}
