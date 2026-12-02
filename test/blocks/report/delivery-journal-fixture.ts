import type { StateOwner as Owner } from "../../../src/core/state/index.ts";
import { digest } from "../../../src/core/trust/index.ts";

export const posting = "~builtin/forge-report-posting-v1";
export const fingerprint = "fp1:" + "1".repeat(64);
export const actor = { kind: "agent", id: "forge-report" } as const;
export const body = "Sanitized fixture bundle";
export const claim = {
  revision: 1,
  target: digest("fixture target"),
  hash: digest(body),
};

export async function withAllocation<T>(
  allocated: (key: string, owner: Owner) => void,
  run: () => Promise<T>,
): Promise<T> {
  const url = new URL("../../../dist/src/core/state/index.js", import.meta.url);
  const { StateOwner } = (await import(
    url.href
  )) as typeof import("../../../src/core/state/index.ts");
  const putNext: Owner["putNext"] = Reflect.get(
    StateOwner.prototype,
    "putNext",
  );
  StateOwner.prototype.putNext = function (ns, prefix, build, actor, options) {
    if (ns !== "forge/work" || !prefix.startsWith("comment:"))
      return putNext.call(this, ns, prefix, build, actor, options);
    const journal = {
      ...options,
      allocated: (key: string) => allocated(key, this),
    };
    return putNext.call(this, ns, prefix, build, actor, journal);
  };
  try {
    return await run();
  } finally {
    StateOwner.prototype.putNext = putNext;
  }
}
