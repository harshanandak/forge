import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as commands from "../../src/assembly/serve/commands.ts";

for (const [kind, reason] of [
  ["owner", "not owned"],
  ["shared", "other accounts"],
  ["link", "link"],
  ["disk", "disk"],
] as const)
  test(
    "private home explains " + kind,
    () => {
      expect(commands.homeFailure(kind)).toContain(reason);
    },
    3000,
  );

for (const present of [true, false])
  test(
    "side file refused only if still present " + present,
    () => {
      const root = mkdtempSync(join(tmpdir(), "side-"));
      try {
        const file = join(root, "x.sqlite-wal");
        if (present) writeFileSync(file, "");
        const check = () =>
          commands.checkedEntry(file, () => {
            throw new Error("owner unavailable");
          });
        if (present) expect(check).toThrow("owner unavailable");
        else expect(check()).toBeUndefined();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    3000,
  );
