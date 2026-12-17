import { readFileSync } from "node:fs";
import { SourceMap, type SourceMapPayload } from "node:module";

export function originalFrame(
  url: string,
  line: number,
  column: number,
): { url: string; line: number; column: number } | undefined {
  try {
    const map = new SourceMap(
      JSON.parse(
        readFileSync(new URL(`${url}.map`), "utf8"),
      ) as SourceMapPayload,
    );
    const entry = map.findEntry(line - 1, column - 1);
    if (!("originalSource" in entry)) return;
    return {
      url: new URL(entry.originalSource, url).href,
      line: entry.originalLine + 1,
      column: entry.originalColumn + 1,
    };
  } catch {
    return;
  }
}
