import { expect, test } from "bun:test";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  lstatSync,
  mkdirSync,
} from "node:fs";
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

for (const kind of [
  "system",
  "foreign",
  "file",
  "extra",
  "link",
  "writable",
  "restart",
])
  test(
    "Linux recovery directory " + kind,
    () => {
      const root = mkdtempSync(join(tmpdir(), "volume-"));
      try {
        const path = join(root, "lost+found");
        if (kind === "file") writeFileSync(path, "");
        else mkdirSync(path, { mode: 0o700 });
        const info = lstatSync(path, { bigint: true });
        info.mode &= ~0o077n;
        info.uid = kind === "foreign" ? 1234n : 0n;
        if (kind === "link") info.isSymbolicLink = () => true;
        if (kind === "writable") info.mode |= 2n;
        const entries = ["lost+found"];
        if (kind === "extra") entries.push("notes");
        if (kind === "restart") entries.push("forge");
        expect(commands.volumeHome(entries, info, "linux")).toBe(
          kind === "system" || kind === "restart",
        );
        expect(commands.volumeHome(entries, info, "darwin")).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    3000,
  );
