import { SourceMap, type SourceMapPayload } from "node:module";
import { basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { nodeProjectFiles } from "../adapters/fs/project-files.ts";

const MAP_BYTES = 16 * 1_048_576;

export function originalFrame(
  url: string,
  line: number,
  column: number,
): { url: string; line: number; column: number } | undefined {
  try {
    const path = fileURLToPath(`${url}.map`);
    const bytes = nodeProjectFiles(dirname(path)).read(
      basename(path),
      MAP_BYTES,
    );
    const map = new SourceMap(
      JSON.parse(new TextDecoder().decode(bytes)) as SourceMapPayload,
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
