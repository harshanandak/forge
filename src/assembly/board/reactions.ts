export const reactionAliases: ReadonlyMap<string, string> = new Map([
  ["+1", "thumbs_up"],
  ["thumbsup", "thumbs_up"],
  ["-1", "thumbs_down"],
  ["thumbsdown", "thumbs_down"],
]);

export function canonicalReactions(
  stored: Record<string, string[]>,
): Record<string, string[]> {
  const reactions = { ...stored };
  for (const [alias, name] of reactionAliases) {
    const actors = reactions[alias];
    if (!actors) continue;
    reactions[name] = [...new Set([...(reactions[name] ?? []), ...actors])];
    delete reactions[alias];
  }
  return reactions;
}
