import { ForgeFailure } from "../contract/failure.ts";

const idCharacters = 49;
const spellingReads = 50;

export const numberOf = (id: string): string =>
  id.slice(id.lastIndexOf("-") + 1);

export function issueIds(text: string): Set<string> {
  const ids = new Set<string>();
  for (const word of text.toLowerCase().match(/[\w-]+/g) ?? []) {
    const parts = word.split("-");
    while (parts.length > 0 && !/^[1-9][0-9]*$/.test(parts.at(-1)!))
      parts.pop();
    const id = parts.join("-");
    if (
      parts.length > 1 &&
      id.length <= idCharacters &&
      parts.every((part) => /^[a-z0-9]+$/.test(part))
    )
      ids.add(id);
  }
  return ids;
}

export async function spellingsOf(
  known: readonly string[],
  candidates: Iterable<string>,
  currentId: (id: string) => Promise<string | undefined>,
): Promise<{ readonly ids: readonly string[]; readonly complete: boolean }> {
  const ids = new Set(known);
  const numbers = new Set(known.map(numberOf));
  let reads = 0;
  for (const candidate of new Set(candidates)) {
    if (ids.has(candidate) || !numbers.has(numberOf(candidate))) continue;
    if (reads === spellingReads) return { ids: [...ids], complete: false };
    reads += 1;
    try {
      const current = await currentId(candidate);
      if (current !== undefined && known.includes(current)) ids.add(candidate);
    } catch (error) {
      const code = error instanceof ForgeFailure ? error.error.code : undefined;
      if (code !== "INPUT_INVALID" && code !== "NOT_FOUND")
        return { ids: [...ids], complete: false };
    }
  }
  return { ids: [...ids], complete: true };
}
