import { digestValue } from "../../src/core/config/pointer.ts";

const opaqueOf = (tag: string): string => tag.trim().replace(/^W\//, "");

const WELL_FORMED = /^(?:W\/)?"[\x21\x23-\x7E]*"$/;

export function weakEtag(payload: unknown): string {
  return `W/"${digestValue(payload).slice(7)}"`;
}

function splitOutsideQuotes(header: string): string[] {
  const parts: string[] = [];
  let quoted = false;
  let current = "";
  for (const char of header) {
    if (char === '"') quoted = !quoted;
    if (char === "," && !quoted) {
      parts.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  parts.push(current);
  return parts;
}

export function ifNoneMatchMatches(
  header: string | null,
  etag: string,
): boolean {
  if (header === null) return false;
  const current = opaqueOf(etag);
  return splitOutsideQuotes(header).some((candidate) => {
    const trimmed = candidate.trim();
    return (
      trimmed === "*" ||
      (WELL_FORMED.test(trimmed) && opaqueOf(trimmed) === current)
    );
  });
}

export function notModifiedResponse(
  etag: string,
  headers: Readonly<Record<string, string>> = {},
): Response {
  return new Response(null, {
    status: 304,
    headers: { ...headers, ETag: etag },
  });
}
