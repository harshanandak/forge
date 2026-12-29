function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") {
    const row = value as Record<string, unknown>;
    return (
      "{" +
      Object.keys(row)
        .sort()
        .map((k) => JSON.stringify(k) + ":" + canonical(row[k]))
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(value) ?? "null";
}
export function mirrorDigest(sha256: (text: string) => string): {
  record: (body: unknown) => string;
  inventory: (rows: readonly Record<string, unknown>[]) => string;
} {
  return {
    record: (body: unknown) => sha256(canonical(body)),
    inventory: (rows: readonly Record<string, unknown>[]) =>
      sha256(
        JSON.stringify(
          rows
            .map(
              ({ collection, key, revision, digest }) =>
                [
                  String(collection),
                  String(key),
                  Number(revision),
                  String(digest),
                ] as const,
            )
            .sort(([ca, ka], [cb, kb]) =>
              ca < cb ? -1 : ca > cb ? 1 : ka < kb ? -1 : ka > kb ? 1 : 0,
            ),
        ),
      ),
  };
}
