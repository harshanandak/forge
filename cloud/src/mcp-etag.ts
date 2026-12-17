import { digestValue } from "../../src/core/config/pointer.ts";

const opaqueOf = (tag: string): string => tag.trim().replace(/^W\//, "");

const WELL_FORMED = /^(?:W\/)?"[\x21\x23-\x7E]*"$/;

export function weakEtag(payload: unknown): string {
  return `W/"${digestValue(payload).slice(7)}"`;
}

export function ifNoneMatchMatches(
  header: string | null,
  etag: string,
): boolean {
  if (header === null) return false;
  const current = opaqueOf(etag);
  return header.split(",").some((candidate) => {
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
