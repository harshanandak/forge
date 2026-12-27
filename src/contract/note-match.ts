const NEAR_DUPLICATE_OVERLAP = 0.9;
const DEFAULT_CONFLICT_THRESHOLD = 1.8;
const CONFLICT_MATCHES = 3;
const STOPWORDS = new Set(
  "a an and are as at be but by do does for from how i if in is it its my of on or our so that the their then there these they this to was we were what when where which who why will with you your".split(
    " ",
  ),
);
const CONTRACTION_ENDING = /(?<=\p{L})['’][a-z](?![\p{L}\p{N}])/gu;
const TERM_TOKEN = /[\p{L}\p{N}][\p{L}\p{N}+#]*/gu;

function words(text: string): Set<string> {
  return new Set(
    text
      .normalize("NFKC")
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean),
  );
}
function foldedText(text: string): string {
  return text.trim().replace(/\s+/gu, " ").toLowerCase();
}
export function terms(text: string): string[] {
  const out: string[] = [];
  for (const match of text
    .normalize("NFKC")
    .toLowerCase()
    .replace(CONTRACTION_ENDING, "")
    .matchAll(TERM_TOKEN))
    if (!STOPWORDS.has(match[0])) out.push(match[0]);
  return out;
}
export function stem(term: string): string {
  return term.length > 3 && term.endsWith("s") ? term.slice(0, -1) : term;
}

export type TextMatch = "duplicate" | "overlap" | undefined;

export function textMatcher(text: string): (other: string) => TextMatch {
  const folded = foldedText(text);
  const own = words(text);
  return (other) => {
    if (foldedText(other) === folded) return "duplicate";
    const theirs = words(other);
    let shared = 0;
    for (const word of own) if (theirs.has(word)) shared += 1;
    const union = own.size + theirs.size - shared;
    return union > 0 && shared / union >= NEAR_DUPLICATE_OVERLAP
      ? "overlap"
      : undefined;
  };
}

export interface DocumentTerms {
  readonly counts: ReadonlyMap<string, number>;
  readonly length: number;
}
export interface TermStatistics {
  readonly documents: number;
  readonly averageLength: number;
  readonly holders: ReadonlyMap<string, number>;
}
export interface Scored<T> {
  readonly document: T;
  readonly score: number;
}

export function countTerms(
  text: string,
  wanted: ReadonlySet<string>,
): DocumentTerms {
  const found = terms(text);
  const counts = new Map<string, number>();
  for (const term of found) {
    const key = stem(term);
    if (wanted.has(key)) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return { counts, length: found.length };
}

export function termStatistics(
  documents: readonly DocumentTerms[],
  wanted: Iterable<string>,
): TermStatistics {
  const holders = new Map<string, number>();
  for (const term of wanted) {
    let count = 0;
    for (const document of documents) if (document.counts.has(term)) count += 1;
    holders.set(term, count);
  }
  return {
    documents: documents.length,
    averageLength:
      documents.reduce((sum, document) => sum + document.length, 0) /
      Math.max(1, documents.length),
    holders,
  };
}

export function scoreDocuments<T extends DocumentTerms>(
  candidates: readonly T[],
  { documents, averageLength, holders }: TermStatistics,
): Scored<T>[] {
  return candidates
    .map((document) => {
      let score = 0;
      for (const [term, held] of holders) {
        const frequency = document.counts.get(term);
        if (frequency === undefined) continue;
        const rarity = Math.log(1 + (documents - held + 0.5) / (held + 0.5));
        const norm =
          1.2 * (0.25 + (0.75 * document.length) / Math.max(1, averageLength));
        score += (rarity * frequency * 2.2) / (frequency + norm);
      }
      return { document, score };
    })
    .filter((entry) => entry.score > 0);
}

export function conflictingNotes<N extends { readonly number: number }>(
  scored: readonly Scored<{ readonly note: N }>[],
  overlaps: Iterable<N>,
  threshold: number = DEFAULT_CONFLICT_THRESHOLD,
): N[] {
  const topics = scored
    .filter(({ score }) => score > threshold)
    .sort(
      (a, b) =>
        b.score - a.score || b.document.note.number - a.document.note.number,
    )
    .slice(0, CONFLICT_MATCHES)
    .map(({ document }) => document.note);
  return [...new Set([...topics, ...overlaps])];
}
