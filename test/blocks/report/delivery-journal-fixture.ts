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
    const journal = {
      ...options,
      allocated: (key: string): undefined => {
        allocated(key, this);
      },
    };
    return putNext.call(this, ns, prefix, build, actor, journal);
  };
  try {
    return await run();
  } finally {
    StateOwner.prototype.putNext = putNext;
  }
}

export const journalUrl = new URL(
  "../../../dist/src/assembly/report-journal.js",
  import.meta.url,
);
export async function loadJournal() {
  return (await import(journalUrl.href)) as {
    openReportJournal: (
      device: Owner,
      key: string,
    ) => {
      readonly active: boolean;
      begin(next: typeof claim): (key: string) => undefined;
      reconcile(
        reader: Pick<Owner, "get">,
        target: string,
        issue: string,
      ): string | undefined;
    };
  };
}
