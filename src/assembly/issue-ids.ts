import { ForgeFailure } from "../contract/failure.ts";

export function checkConnectedIssueId(id: string, prefix: unknown): void {
  const match = /^([a-z0-9]+(?:-[a-z0-9]+)*)-(\d+)$/iu.exec(id);
  const known = typeof prefix === "string";
  if (!match)
    throw new ForgeFailure({
      code: "INPUT_INVALID",
      retry: "never",
      message: `Invalid issue id ${JSON.stringify(id)}; expected <prefix>-<n>${known ? ` (for example ${prefix}-1)` : ""}`,
    });
  const given = match[1]!.toLowerCase();
  if (known && given !== prefix)
    throw new ForgeFailure({
      code: "INPUT_INVALID",
      retry: "never",
      message: `Unknown id prefix ${given} in ${id}; this project's ids carry ${prefix}`,
    });
}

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
  const numbers = new Set(known.map(numberOf));
  const unknown = [...new Set(candidates)].filter(
    (id) => !known.includes(id) && numbers.has(numberOf(id)),
  );
  const matched = new Set(known);
  let complete = unknown.length <= spellingReads;
  await Promise.all(
    unknown.slice(0, spellingReads).map(async (id) => {
      try {
        const current = await currentId(id);
        if (current !== undefined && known.includes(current)) matched.add(id);
      } catch (error) {
        const code =
          error instanceof ForgeFailure ? error.error.code : undefined;
        if (code !== "INPUT_INVALID" && code !== "NOT_FOUND") complete = false;
      }
    }),
  );
  return {
    ids: [...new Set([...known, ...unknown])].filter((id) => matched.has(id)),
    complete,
  };
}
