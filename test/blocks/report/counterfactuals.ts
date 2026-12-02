export function replaceOnce(
  source: string,
  anchor: string,
  replacement: string,
): string {
  if (source.split(anchor).length !== 2 || anchor === replacement)
    throw new Error(`Expected one changed mutation anchor: ${anchor}`);
  return source.replace(anchor, () => replacement);
}

export async function withCommentFault(
  fault: "refused" | "lost acknowledgement" | "altered body",
  run: (attempts: () => number) => Promise<void>,
) {
  const state = new URL(
    "../../../dist/src/core/state/index.js",
    import.meta.url,
  );
  const contract = new URL(
    "../../../dist/src/contract/failure.js",
    import.meta.url,
  );
  const { StateOwner } = (await import(
    state.href
  )) as typeof import("../../../src/core/state/index.ts");
  const { ForgeFailure } = (await import(
    contract.href
  )) as typeof import("../../../src/contract/failure.ts");
  const putNext: typeof StateOwner.prototype.putNext = Reflect.get(
    StateOwner.prototype,
    "putNext",
  );
  let attempts = 0;
  StateOwner.prototype.putNext = function (ns, prefix, build, actor, options) {
    if (ns !== "forge/work" || !prefix.startsWith("comment:") || attempts > 0)
      return putNext.call(this, ns, prefix, build, actor, options);
    attempts++;
    if (fault === "altered body")
      return putNext.call(
        this,
        ns,
        prefix,
        (key, number) => {
          const entry = build(key, number);
          const { id, body } = entry.value as { id: string; body: string };
          return {
            ...entry,
            value: { id, body: body.replace('"v": 1', '"v": 2') },
          };
        },
        actor,
        options,
      );
    if (fault === "lost acknowledgement")
      putNext.call(this, ns, prefix, build, actor, options);
    throw new ForgeFailure({
      code: fault === "refused" ? "GRANT_REQUIRED" : "INVOCATION_TIMEOUT",
      message: "FixturePrivateWriterDetail",
      retry: fault === "refused" ? "never" : "reconcile_first",
    });
  };
  try {
    await run(() => attempts);
  } finally {
    StateOwner.prototype.putNext = putNext;
  }
}
