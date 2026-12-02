export function parseJsonWithUniqueNames(text: string): unknown {
  const value: unknown = JSON.parse(text);
  const scopes: (Set<string> | undefined)[] = [];
  for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]]/g)) {
    const token = match[0];
    if (token === "{") scopes.push(new Set<string>());
    else if (token === "[") scopes.push(undefined);
    else if (token === "}" || token === "]") scopes.pop();
    else if (/^\s*:/.test(text.slice(match.index + token.length))) {
      const names = scopes.at(-1);
      const name = JSON.parse(token) as string;
      if (!names || names.has(name)) throw new Error("Duplicate member name");
      names.add(name);
    }
  }
  return value;
}
