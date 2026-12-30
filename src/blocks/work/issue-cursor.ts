export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object" && value !== null)
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "undefined";
}

export function issueCursor(
  input: { after?: string; limit?: number },
  mode: string | undefined,
  order: readonly string[],
  count: number,
  ids: () => string[],
  sha256: ((text: string) => string) | undefined,
  fail: (code: string, message: string) => never,
): { offset: number; limit: number; cursor: (position: number) => string } {
  const { after, limit = 1000, ...filters } = input;
  let fingerprint: string | undefined;
  const cursor = (position: number) => {
    if (!sha256)
      fail("UNAVAILABLE", "Issue pagination requires crypto service");
    fingerprint ??= sha256(canonical([mode ?? "list", order, filters, ids()]));
    return position + ":" + fingerprint;
  };
  let offset = 0;
  if (after !== undefined) {
    offset = Number(after.split(":")[0]);
    if (
      !Number.isSafeInteger(offset) ||
      offset < 1 ||
      offset >= count ||
      cursor(offset) !== after
    )
      fail(
        "INPUT_INVALID",
        "Invalid or stale after cursor. Restart with the same filters.",
      );
  }
  return { offset, limit, cursor };
}
