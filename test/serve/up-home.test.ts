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

for (const name of [
  "x.sqlite-wal",
  "admin.token.12345678-1234-1234-1234-123456789abc.tmp",
])
  for (const present of [true, false])
    test(
      name + " refused only if still present " + present,
      () => {
        const root = mkdtempSync(join(tmpdir(), "side-"));
        try {
          const file = join(root, name);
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

test("home details retain only the entry and system code", () => {
  const root = join(tmpdir(), "account");
  const error = Object.assign(new Error("S-1-5-18"), {
    code: "EACCES",
    path: join(root, "index.sqlite-wal"),
  });
  expect(commands.homeDetail(error, root)).toBe(" (index.sqlite-wal EACCES)");
  expect(
    commands.homeDetail(new Error("Windows security API failed (32)"), root),
  ).toBe(" (Windows 32)");
  expect(
    commands.homeDetail(
      Object.assign(error, { code: "E_ACCOUNT", path: root }),
      root,
    ),
  ).toBe("");
}, 3000);
