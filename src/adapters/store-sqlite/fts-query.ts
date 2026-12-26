export const MAX_FTS_TERMS = 32;
export function sanitizeFtsTerms(terms: readonly string[]): string | undefined {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of terms) {
    const term = raw.replaceAll("\0", "").trim();
    if (term.length === 0 || seen.has(term)) continue;
    seen.add(term);
    unique.push(term);
  }
  if (unique.length === 0 || unique.length > MAX_FTS_TERMS) return undefined;
  return unique.map((term) => `"${term.replaceAll('"', '""')}"`).join(" OR ");
}
